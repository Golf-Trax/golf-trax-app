/**
 * Repository for rounds (drafts + completed). Wraps Dexie access and keeps
 * derived totals in sync on write. Another account's rounds are treated as absent
 * throughout (`visibleRounds.ts`).
 */
import { db } from './db'
import { accountReady, accountSettled, newRoundOwner } from './accountRepo'
import type { ScoreOp } from '@/domain/scoreOps'
import { hiddenRounds, isShown, shown, viewerReady, VIEWER_TABLES } from './visibleRounds'
import { markCoursePlayed } from './coursesRepo'
import type { Gender, HoleEntry, Round, RoundLength } from './types'
import type { ApiCourse } from '@/api/types'
import { findTee, formatCourseName } from '@/domain/course'
import { sortableDate } from '@/domain/dates'
import { baseBeforeEdit } from '@/domain/serverCard'
import { buildHoles, computeTotals, type HolePatch } from '@/domain/round'
import {
  enterHolePatches,
  finishScoredRound,
  forgetScores,
  notifyScoresChanged,
  opsOf,
} from './scoreRepo'

/**
 * Create a new draft round from a course + selected tee + round length,
 * snapshotting per-hole par/handicap/yardage. Persists and returns it.
 */
export async function createDraftRound(
  course: ApiCourse,
  gender: Gender,
  teeName: string,
  roundLength: RoundLength,
): Promise<Round> {
  const tee = findTee(course, gender, teeName)
  if (!tee) throw new Error(`Tee not found: ${gender}/${teeName}`)

  const holes = buildHoles(tee, roundLength)
  if (holes.length === 0) throw new Error('Selected tee has no holes for this round length.')

  const now = new Date().toISOString()
  const totals = computeTotals(holes)
  const draft: Omit<Round, 'owner'> = {
    id: crypto.randomUUID(),
    courseId: course.id,
    courseName: formatCourseName(course),
    clubName: course.club_name,
    gender,
    teeName,
    roundLength,
    status: 'draft',
    date: now,
    holes,
    totalScore: totals.totalScore,
    totalPar: totals.totalPar,
    updatedAt: now,
    // Phase 2 sync bookkeeping. `dirty = 1` on every write (§5.2); the push
    // additionally filters to completed rounds (§11.11), so a dirty draft is
    // never actually pushed.
    dirty: 1,
  }
  await accountReady()
  const round = await db.transaction('rw', db.rounds, db.linkState, async () => {
    const owned: Round = { ...draft, owner: await newRoundOwner() }
    await db.rounds.add(owned)
    return owned
  })
  notifyScoresChanged(round.id)
  return round
}

/** Fetch a round by id, treating a soft-deleted (tombstoned) round as absent. */
export async function getRound(id: string): Promise<Round | undefined> {
  const round = await db.rounds.get(id)
  return round && !round.deletedAt && (await isShown(round)) ? round : undefined
}

/** A round's score log, for display. Empty for a round {@link getRound} won't return. */
export async function getRoundOps(id: string): Promise<ScoreOp[]> {
  return (await getRound(id)) ? opsOf(id) : []
}

/**
 * Patch holes within a round, through the score log (`scoreRepo`), which keeps
 * GIR and totals in step. Works on drafts and finalized rounds, and never changes
 * `status`, notes or ownership. The patches are recorded all or none.
 */
export function updateHolesInRound(id: string, patches: HolePatch[]): Promise<void> {
  return enterHolePatches(id, patches)
}

/** {@link updateHolesInRound} for one hole. */
export function updateHoleInRound(
  id: string,
  index: number,
  patch: Partial<HoleEntry>,
): Promise<void> {
  return enterHolePatches(id, [{ index, patch }])
}

/** Update a round's free-text notes. */
export async function updateRoundNotes(id: string, notes: string): Promise<void> {
  // No wait once it is ready: writes then start in the order they were made.
  if (!accountSettled()) await viewerReady()
  await db.transaction('rw', VIEWER_TABLES, async () => {
    const round = await db.rounds.get(id)
    if (!round || !(await isShown(round))) return
    const base = baseBeforeEdit(round)
    await db.rounds.update(id, {
      ...(base && { base }),
      notes,
      updatedAt: new Date().toISOString(),
      dirty: 1,
      restored: undefined,
    })
  })
}

/** All draft rounds, most-recently-updated first. Excludes tombstones. */
export async function getDraftRounds(): Promise<Round[]> {
  const drafts = await db.rounds.where('status').equals('draft').toArray()
  const live = await shown(drafts.filter((r) => !r.deletedAt))
  return live.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/** All completed rounds, newest first (by play date). Excludes tombstones. */
export async function getCompletedRounds(): Promise<Round[]> {
  const rounds = await db.rounds.where('status').equals('complete').toArray()
  const live = await shown(rounds.filter((r) => !r.deletedAt))
  return live.sort((a, b) => sortableDate(b.date).localeCompare(sortableDate(a.date)))
}

/** Count of live (non-tombstoned) rounds, for the Settings summary. */
export async function countRounds(): Promise<number> {
  const live = await db.rounds.filter((r) => !r.deletedAt).toArray()
  return (await shown(live)).length
}

/** Rounds the server wouldn't take, among those shown. */
export async function countRefusedRounds(): Promise<number> {
  const refused = await db.rounds.filter((r) => r.refused === 1 && !r.deletedAt).toArray()
  return (await shown(refused)).length
}

/** How many rounds wait here for another account: all that anybody else may know of them. */
export async function countHiddenRounds(): Promise<number> {
  return (await hiddenRounds()).length
}

/**
 * Whether at least one live (non-tombstoned) round exists. Unlike
 * {@link countRounds}, this stops at the first live round instead of reading
 * and deserializing every record, so for a populated library it's far cheaper
 * than a full count — the win that matters on the cold-start Home screen, which
 * only needs "are there any rounds?". (The `deletedAt` predicate can't use an
 * index, so an empty or all-tombstone table still scans fully.)
 */
export async function hasAnyRound(): Promise<boolean> {
  const first = await db.rounds.filter((r) => !r.deletedAt).first()
  if (!first) return false
  return (await isShown(first)) || (await countRounds()) > 0
}

/** Finalize a draft: mark complete, refresh totals, stamp the course as played. */
export async function finalizeRound(id: string): Promise<void> {
  const { round } = await finishScoredRound(id)
  await markCoursePlayed(round.courseId, new Date(round.date))
}

/**
 * Delete a round. A round that has been synced, or may have been (pushed and
 * never answered, or restored from a backup), is
 * **soft-deleted** — a tombstone (`deletedAt` + `dirty`) that propagates the
 * delete to other devices (PHASE2.md §5.2). The tombstone is hidden from all
 * reads and retained locally until it is reaped after the 90-day TTL once it
 * has synced — see `reapTombstones` in the sync engine, which mirrors the
 * server's own TTL GC (§11.3). A restored or sent round counts as possibly
 * synced. A never-synced, local-only round has nothing to
 * propagate to, so it is hard-deleted immediately — preserving the MVP's
 * behavior for the pure-local user and avoiding a tombstone that would linger
 * with no account to sync (and reap) it away. So is any draft: drafts are never
 * pushed. An account's finished round without a version is not so certain, as the
 * server's answer to its first push may have been lost, so it leaves a tombstone.
 */
export async function deleteRound(id: string): Promise<void> {
  await viewerReady()
  const deleted = await db.transaction('rw', [...VIEWER_TABLES, db.scoreOps], async () => {
    const round = await db.rounds.get(id)
    if (!round || !(await isShown(round))) return false
    // A restored round, or one pushed without a reply, may be on the server even
    // though this device holds no version for it: a hard delete would not stick.
    const neverSynced =
      round.version === undefined &&
      !round.restored &&
      !round.sent?.length &&
      (round.status === 'draft' || round.owner === undefined || round.owner === 'local')
    if (neverSynced) await db.rounds.delete(id)
    else await db.rounds.update(id, { deletedAt: new Date().toISOString(), dirty: 1 })
    await forgetScores(id)
    return true
  })
  if (deleted) notifyScoresChanged(id)
}
