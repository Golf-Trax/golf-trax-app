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

/** A copy of `round` under a fresh id, with no server history. */
export function asRestoredCopy(round: Round): Round {
  const copy: Round = { ...round, id: restoredId(round.id), dirty: 1, restored: 1 }
  delete copy.deletedAt
  delete copy.version
  delete copy.serverUpdatedAt
  delete copy.refused
  delete copy.sent
  return copy
}

/** Whether two copies of a round hold the same play data and note. */
export function sameContent(a: Round, b: Round): boolean {
  const key = (r: Round) =>
    JSON.stringify([
      r.courseId,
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
  return key(a) === key(b)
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

/** Whether writing `incoming` over `local` would change something `local` holds. */
function wouldWipe(incoming: Round, local: Round): boolean {
  if (incoming.notes !== undefined && local.notes !== undefined && incoming.notes !== local.notes) {
    return true
  }
  return local.holes.some((mine) => {
    const theirs = incoming.holes.find((h) => h.holeNumber === mine.holeNumber)
    return (['score', 'putts', 'fairwayHit'] as const).some(
      (key) => mine[key] !== undefined && mine[key] !== theirs?.[key],
    )
  })
}

/**
 * Whether `incoming`, though edited later, may not have seen what the device's
 * copy holds, so that neither should replace the other. That is so when the
 * device's copy has a server history and either the backup was built on an older
 * version of it or the device has edits not yet pushed; and when the id is a
 * copy's (`~N`), which two separate edits can arrive at independently.
 */
function conflicts(incoming: Round, local: Round): boolean {
  if (!supersedes(incoming, local) || !wouldWipe(incoming, local)) return false
  if (/~\d+$/.test(incoming.id)) return true
  const version = local.version ?? 0
  return version > 0 && (local.dirty === 1 || (incoming.version ?? 0) < version)
}

/** Merge one live backup round into the device's live round of the same id. */
function mergeLive(local: Round, incoming: Round, now: string): RoundMerge {
  if (supersedes(incoming, local)) {
    const next: Round = { ...incoming, id: local.id, dirty: 1, restored: 1 }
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
    if (local.sent) next.sent = local.sent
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
  let local = find(candidate.id)
  // Deleted on this device: bring it back as a copy, using whichever content is
  // newer (the deleted row may hold later edits than the backup).
  while (local?.deletedAt) {
    const best = supersedes(candidate, local) ? candidate : local
    const notes = best.notes ?? candidate.notes ?? local.notes
    candidate = asRestoredCopy({
      ...best,
      ...(notes === undefined ? {} : { notes }),
      id: local.id,
      owner: local.owner,
    })
    local = find(candidate.id)
  }
  // Keep both rather than wipe one.
  while (local && !local.deletedAt && conflicts(candidate, local)) {
    candidate = asRestoredCopy({ ...candidate, id: local.id, owner: local.owner })
    local = find(candidate.id)
  }
  // The copy's own id was deleted: move along the chain as above.
  if (local?.deletedAt) return mergeRound(candidate, find, now)
  if (!local) {
    if (hasTwin(candidate, find)) return { outcome: 'unchanged', write: null }
    return { outcome: 'added', write: { ...candidate, dirty: 1, restored: 1 } }
  }
  return mergeLive(local, candidate, now)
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
