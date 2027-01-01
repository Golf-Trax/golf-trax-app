/**
 * Pure merge rules for restoring a backup onto a device that already has data.
 *
 * The contract: a restore never replaces something on the device with an older
 * copy, never deletes anything, and brings back whatever the device is missing —
 * including rounds the golfer deleted. Sync bookkeeping (`version`, `owner`,
 * `serverUpdatedAt`) belongs to the device and is not rolled back by a backup.
 */
import type { CachedCourse, Profile, Round } from '@/db/types'
import { hasTeeData } from './course'
import { isManualCourseId, nextManualCourseId } from './manualCourse'

/** Epoch ms of a timestamp; a missing or unreadable one sorts before any real one. */
function timeOf(iso: string | undefined): number {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : -Infinity
}

/**
 * The id under which to bring back a round whose own id was deleted. Delete wins
 * in sync (PHASE2.md §11.2), so a deleted id can never be made live again — the
 * round returns as a copy instead. Deterministic, so restoring the same backup
 * twice (or on two devices) yields one copy, not several.
 */
export function restoredId(id: string): string {
  const m = /^(.*)~(\d+)$/.exec(id)
  return m ? `${m[1]}~${Number(m[2]) + 1}` : `${id}~1`
}

/**
 * `round` under the next id of its chain, with no server history. Keeps the
 * `restored` marker only if `round` had it: an edit made here must not be taken
 * for an old backup just because its copy id was in use.
 */
export function asCopy(round: Round): Round {
  const copy: Round = { ...round, id: restoredId(round.id), dirty: 1 }
  delete copy.deletedAt
  delete copy.version
  delete copy.serverUpdatedAt
  delete copy.refused
  delete copy.sent
  delete copy.deduped
  return copy
}

/** A copy of a backup's (or a restored) round under a fresh id. */
export function asRestoredCopy(round: Round): Round {
  return { ...asCopy(round), restored: 1 }
}

/**
 * Whether two rounds are on the same course. Hand-entered course ids are only
 * unique per device (a restore may renumber one), so for those the names decide.
 */
export function sameCourse(a: Round, b: Round): boolean {
  if (a.courseId === b.courseId) return true
  return (
    isManualCourseId(a.courseId) &&
    isManualCourseId(b.courseId) &&
    a.courseName === b.courseName &&
    a.clubName === b.clubName
  )
}

/** Everything a golfer sees of a round apart from its course, as one string. */
function playKey(r: Round): string {
  return JSON.stringify([
    r.gender,
    r.teeName,
    r.roundLength,
    r.status,
    r.date,
    r.holes.map((h) => [
      h.holeNumber,
      h.par,
      h.handicap,
      h.yardage,
      h.score ?? null,
      h.fairwayHit ?? null,
      h.putts ?? null,
    ]),
    r.notes ?? '',
  ])
}

/** {@link sameContent} as a value that can be stored and compared later. */
export function contentKey(r: Round): string {
  const course = isManualCourseId(r.courseId) ? [r.courseName, r.clubName] : r.courseId
  return JSON.stringify([course, playKey(r)])
}

/** Whether two copies of a round hold the same play data and note. */
export function sameContent(a: Round, b: Round): boolean {
  return sameCourse(a, b) && playKey(a) === playKey(b)
}

/** Where an id sits in its copy chain: `r`, `r~1`, `r~2`, … */
function chainOf(id: string): { base: string; n: number } {
  const m = /^(.*)~(\d+)$/.exec(id)
  return m ? { base: m[1], n: Number(m[2]) } : { base: id, n: 0 }
}

/**
 * Saved copies of one round that say exactly what another copy says
 * (PHASE2.md §11.14). The earliest in the chain always stays, so two devices
 * can never each remove the copy the other one kept.
 *
 * A copy the server may hold is only listed once `synced` (straight after a
 * pull) and the one staying is on the server too, with nothing left to push.
 * Copies belonging to different owners are never compared.
 */
export function redundantCopies(
  rounds: Round[],
  { synced = false } = {},
): { drop: Round; keep: Round }[] {
  const chains = new Map<string, Round[]>()
  for (const r of rounds) {
    if (r.deletedAt || r.refused || r.status !== 'complete') continue
    const key = JSON.stringify([chainOf(r.id).base, r.owner ?? 'local'])
    chains.set(key, [...(chains.get(key) ?? []), r])
  }
  const found: { drop: Round; keep: Round }[] = []
  for (const chain of chains.values()) {
    const kept: Round[] = []
    for (const r of chain.sort((a, b) => chainOf(a.id).n - chainOf(b.id).n)) {
      const keep = kept.find((k) => sameContent(k, r))
      const held = r.version !== undefined || !!r.sent?.length
      if (keep && (!held || (synced && keep.version !== undefined && keep.dirty !== 1))) {
        found.push({ drop: r, keep })
      } else {
        kept.push(r)
      }
    }
  }
  return found
}

/**
 * Whether `incoming` should supersede the content of `current`. A saved round
 * always beats a draft copy; otherwise only a strictly later edit wins.
 */
function supersedes(incoming: Round, current: Round): boolean {
  if (current.status === 'complete' && incoming.status === 'draft') return false
  return timeOf(incoming.updatedAt) > timeOf(current.updatedAt)
}

export type RoundOutcome = 'added' | 'updated' | 'keptNewer' | 'unchanged'

export interface RoundMerge {
  outcome: RoundOutcome
  /** The row to write, or null when the device already has the best copy. */
  write: Round | null
}

/**
 * Whether writing `incoming` over `local` would change something `local` holds.
 * A note `incoming` never had does not count: it is carried over.
 */
function wouldWipe(incoming: Round, local: Round): boolean {
  if (local.notes && incoming.notes !== undefined && incoming.notes !== local.notes) {
    return true
  }
  return local.holes.some((mine) => {
    const theirs = incoming.holes.find((h) => h.holeNumber === mine.holeNumber)
    return (['score', 'putts', 'fairwayHit'] as const).some(
      (key) => mine[key] !== undefined && mine[key] !== theirs?.[key],
    )
  })
}

/** Merge one live backup round into the device's live round of the same id. */
function mergeLive(local: Round, incoming: Round, now: string): RoundMerge {
  if (supersedes(incoming, local)) {
    const next: Round = { ...incoming, id: local.id, dirty: 1, restored: 1 }
    // `restored` yields to a newer server copy. Edits still waiting to be pushed
    // must not, so a row holding some keeps only the marker it already had.
    if (local.dirty === 1 && !local.restored) delete next.restored
    // What this device has pushed is its own knowledge, not the backup's.
    if (local.sent) next.sent = local.sent
    else delete next.sent
    // A copy that never had a note must not erase the device's.
    if (next.notes === undefined && local.notes !== undefined) next.notes = local.notes
    // Sync bookkeeping stays the device's. A higher version on the incoming
    // copy means it descends from a later server write, so that is its base.
    next.owner = local.owner
    if (local.refused) next.refused = local.refused
    else delete next.refused
    const version = Math.max(local.version ?? 0, incoming.version ?? 0)
    if (version > 0) next.version = version
    else delete next.version
    next.serverUpdatedAt =
      (incoming.version ?? 0) > (local.version ?? 0)
        ? incoming.serverUpdatedAt
        : local.serverUpdatedAt
    return { outcome: 'updated', write: next }
  }
  // The device's copy stays. If it holds no note at all and the backup does,
  // the note is something missing from the device, so bring it back.
  if (local.notes === undefined && incoming.notes) {
    // Step the timestamp just past the device's, so the push sees a change but
    // a later restore of a genuinely newer copy still counts as newer.
    const t = timeOf(local.updatedAt)
    const write: Round = {
      ...local,
      notes: incoming.notes,
      updatedAt: Number.isFinite(t) ? new Date(t + 1).toISOString() : now,
      dirty: 1,
    }
    // `restored` yields to a newer server copy. Edits still waiting to be pushed
    // must not, so leave them to sync's usual keep-both rule.
    if (local.dirty !== 1) write.restored = 1
    return { outcome: 'updated', write }
  }
  const same = timeOf(incoming.updatedAt) === timeOf(local.updatedAt) && incoming.status === local.status
  return { outcome: same ? 'unchanged' : 'keptNewer', write: null }
}

/**
 * Whether the same round is already here under another id of its chain (the
 * original, or a restored copy of it), content and all.
 */
function hasTwin(round: Round, find: (id: string) => Round | undefined): boolean {
  const base = round.id.replace(/~\d+$/, '')
  const own = Number(round.id.slice(base.length + 1))
  for (let n = 0, id = base; ; n++, id = restoredId(id)) {
    const row = find(id)
    if (row && !row.deletedAt && sameContent(row, round)) return true
    if (!row && n > own) return false
  }
}

/** Whether `row` already has every score, putt, fairway and note of `round`. */
function covers(row: Round, round: Round): boolean {
  // A note the row lacks is not in the way: merging carries it over.
  return !wouldWipe(row, round)
}

/**
 * Whether `incoming` must go beside `local` instead of being merged into it.
 * `displaced` means `local` is not the row `incoming` came from: it is further
 * along the copy chain, and may hold something unrelated.
 */
function keepBoth(incoming: Round, local: Round, displaced: boolean): boolean {
  // Never replace something entered on this device.
  if (supersedes(incoming, local)) return wouldWipe(incoming, local)
  // Merging would drop `incoming`. That is right for an older copy of the same
  // round, but not for a different one that merely has the same copy id (`~N`):
  // two devices can arrive at one independently. A server version on both says
  // they are the same document.
  const unrelated =
    displaced || (/~\d+$/.test(incoming.id) && !(incoming.version && local.version))
  return unrelated && !covers(local, incoming)
}

/**
 * Decide what restoring `incoming` should do. `find` looks up the device's row
 * (live or tombstone) by id.
 *
 * Returns null for a tombstone in the backup: restoring never deletes, and a
 * round the backup itself records as deleted is not one to bring back.
 */
export function mergeRound(
  incoming: Round,
  find: (id: string) => Round | undefined,
  now: string,
): RoundMerge | null {
  if (incoming.deletedAt) return null
  let candidate: Round = { ...incoming }
  let displaced = false
  for (;;) {
    const local = find(candidate.id)
    if (!local) break
    if (local.deletedAt) {
      // Deleted on this device: bring it back as a copy, using whichever content
      // is newer (the deleted row may hold later edits than the backup). A
      // displaced round skips the row, which is not a deleted version of it.
      // A removed duplicate is not a deleted round: it has nothing of its own.
      const ignore = displaced || !!local.deduped
      const best = ignore || supersedes(candidate, local) ? candidate : local
      const notes = best.notes ?? candidate.notes ?? local.notes
      candidate = asRestoredCopy({
        ...best,
        ...(notes === undefined || ignore ? {} : { notes }),
        id: local.id,
        owner: local.owner,
      })
      // Rows further along may be other copies, deleted or not.
      displaced = true
    } else if (keepBoth(candidate, local, displaced)) {
      candidate = asRestoredCopy({ ...candidate, id: local.id, owner: local.owner })
      displaced = true
    } else {
      return mergeLive(local, candidate, now)
    }
  }
  if (hasTwin(candidate, find)) return { outcome: 'unchanged', write: null }
  const write: Round = { ...candidate, dirty: 1, restored: 1 }
  // The server's refusal was of the other device's copy; this one is untried.
  delete write.refused
  return { outcome: 'added', write }
}

function isComplete(c: CachedCourse): boolean {
  return c.hydrated === true || hasTeeData(c) || isManualCourseId(c.id)
}

function latest(a: string | undefined, b: string | undefined): string | undefined {
  return timeOf(b) > timeOf(a) ? b : a
}

/**
 * Manual course ids are only unique per device. A backup course whose id now
 * belongs to a different hand-entered course gets another id (the one it was
 * given by an earlier restore, if any). Returns the courses to merge and the
 * old → new ids to apply to the backup's rounds.
 */
export function rehomeManualCourses(
  local: CachedCourse[],
  incoming: CachedCourse[],
): { courses: CachedCourse[]; moved: Map<string, string> } {
  const moved = new Map<string, string>()
  const byId = new Map(local.map((c) => [c.id, c]))
  const taken = [...local, ...incoming].map((c) => c.id)
  const identity = (c: CachedCourse) => JSON.stringify([c.club_name, c.course_name, c.tees])
  const courses = incoming.map((course) => {
    const holder = byId.get(course.id)
    if (!holder || !isManualCourseId(course.id) || !differentManualCourse(holder, course)) {
      return course
    }
    let id = local.find((c) => isManualCourseId(c.id) && identity(c) === identity(course))?.id
    if (!id) {
      id = nextManualCourseId(taken)
      taken.push(id)
    }
    moved.set(course.id, id)
    return { ...course, id }
  })
  return { courses, moved }
}

function differentManualCourse(a: CachedCourse, b: CachedCourse): boolean {
  return a.club_name !== b.club_name || a.course_name !== b.course_name
}

/** The course row to write, or null to leave the device's as it is. */
export function mergeCourse(local: CachedCourse | undefined, incoming: CachedCourse): CachedCourse | null {
  if (!local) return incoming
  // Manual ids are only unique per device, so a different name under the same id
  // is a different hand-entered course: never overwrite it.
  const clash = isManualCourseId(local.id) && differentManualCourse(local, incoming)
  // A lean search result never replaces a full record; otherwise newer wins.
  const takeIncoming =
    !clash &&
    (isComplete(incoming) !== isComplete(local)
      ? isComplete(incoming)
      : timeOf(incoming.cachedAt) > timeOf(local.cachedAt))
  const base = takeIncoming ? incoming : local
  const lastPlayedDate = clash
    ? local.lastPlayedDate
    : latest(local.lastPlayedDate, incoming.lastPlayedDate)
  if (!takeIncoming && lastPlayedDate === local.lastPlayedDate) return null
  return { ...base, lastPlayedDate }
}

/** The profile to write, or null to leave the device's as it is. */
export function mergeProfile(local: Profile | undefined, incoming: Profile): Profile | null {
  if (!local) return incoming
  if (timeOf(incoming.updatedAt) > timeOf(local.updatedAt)) {
    return { ...incoming, name: incoming.name ?? local.name }
  }
  if (local.name === undefined && incoming.name !== undefined) {
    return { ...local, name: incoming.name }
  }
  return null
}
