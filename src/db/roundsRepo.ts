/**
 * Repository for rounds (drafts + completed). Wraps Dexie access and keeps
 * derived totals in sync on write.
 */
import { db } from './db'
import { markCoursePlayed } from './coursesRepo'
import type { Gender, Round, RoundLength } from './types'
import type { ApiCourse } from '@/api/types'
import { findTee, formatCourseName } from '@/domain/course'
import { applyHolePatches, buildHoles, computeTotals, type HolePatch } from '@/domain/round'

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
  const round: Round = {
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
    // never actually pushed. `owner = 'local'` until an account adopts it.
    dirty: 1,
    owner: 'local',
  }
  await db.rounds.add(round)
  return round
}

/** Fetch a round by id, treating a soft-deleted (tombstoned) round as absent. */
export async function getRound(id: string): Promise<Round | undefined> {
  const round = await db.rounds.get(id)
  return round && !round.deletedAt ? round : undefined
}

/** Persist a round, refreshing derived totals and the updatedAt timestamp. */
export async function saveRound(round: Round): Promise<void> {
  const totals = computeTotals(round.holes)
  await db.rounds.put({
    ...round,
    totalScore: totals.totalScore,
    totalPar: totals.totalPar,
    updatedAt: new Date().toISOString(),
    dirty: 1,
    // Edited by the golfer, so no longer just what a backup held.
    restored: undefined,
  })
}

/**
 * Patch holes within a round, re-deriving GIR and refreshing totals. Works on
 * both drafts and finalized rounds, and never changes `status`, notes or sync
 * bookkeeping. The read and the write share one transaction so that
 * back-to-back calls cannot overwrite each other.
 */
export async function updateHolesInRound(id: string, patches: HolePatch[]): Promise<void> {
  await db.transaction('rw', db.rounds, async () => {
    const round = await db.rounds.get(id)
    if (!round) throw new Error('Round not found')
    const holes = applyHolePatches(round.holes, patches)
    const totals = computeTotals(holes)
    await db.rounds.update(id, {
      holes,
      totalScore: totals.totalScore,
      totalPar: totals.totalPar,
      updatedAt: new Date().toISOString(),
      dirty: 1,
      restored: undefined,
    })
  })
}

/** Update a round's free-text notes. */
export async function updateRoundNotes(id: string, notes: string): Promise<void> {
  await db.rounds.update(id, {
    notes,
    updatedAt: new Date().toISOString(),
    dirty: 1,
    restored: undefined,
  })
}

/** All draft rounds, most-recently-updated first. Excludes tombstones. */
export async function getDraftRounds(): Promise<Round[]> {
  const drafts = await db.rounds.where('status').equals('draft').toArray()
  return drafts.filter((r) => !r.deletedAt).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/** All completed rounds, newest first (by play date). Excludes tombstones. */
export async function getCompletedRounds(): Promise<Round[]> {
  const rounds = await db.rounds.where('status').equals('complete').toArray()
  return rounds.filter((r) => !r.deletedAt).sort((a, b) => b.date.localeCompare(a.date))
}

/** Count of live (non-tombstoned) rounds, for the Settings summary. */
export async function countRounds(): Promise<number> {
  return db.rounds.filter((r) => !r.deletedAt).count()
}

/**
 * Count of live *completed* rounds — the figure the cloud prompt keys off, and
 * what a user means by "my rounds". Unlike {@link countRounds}, drafts are
 * excluded.
 *
 * **Not a cheap count.** The `status` index narrows the range scanned, but the
 * `deletedAt` predicate can't be indexed, and a `.filter()` makes Dexie fall
 * back to iterating a value cursor — so every completed round is deserialized
 * with its full `holes` array, just as in {@link getCompletedRounds}. Callers on
 * hot or cold-start paths should gate this behind whatever actually needs the
 * number (see `features/home/SignedInBanner.tsx`).
 */
export async function countCompletedRounds(): Promise<number> {
  return db.rounds
    .where('status')
    .equals('complete')
    .filter((r) => !r.deletedAt)
    .count()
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
  return first !== undefined
}

/** Finalize a draft: mark complete, refresh totals, stamp the course as played. */
export async function finalizeRound(id: string): Promise<void> {
  const round = await db.transaction('rw', db.rounds, db.syncState, async () => {
    const current = await db.rounds.get(id)
    if (!current) throw new Error('Round not found')
    const totals = computeTotals(current.holes)
    // Saved while signed in: it is that account's, even if it can't be pushed
    // yet, so sign-out warns about it and the next account never receives it.
    const userId = (await db.syncState.get('sync'))?.userId
    await db.rounds.update(id, {
      status: 'complete',
      totalScore: totals.totalScore,
      totalPar: totals.totalPar,
      updatedAt: new Date().toISOString(),
      dirty: 1,
      restored: undefined,
      ...(userId && (current.owner ?? 'local') === 'local' ? { owner: userId } : {}),
    })
    return current
  })
  await markCoursePlayed(round.courseId, new Date(round.date))
}

/**
 * Delete a round. A round the server may hold (synced, or pushed and never
 * answered) is
 * **soft-deleted** — a tombstone (`deletedAt` + `dirty`) that propagates the
 * delete to other devices (PHASE2.md §5.2). The tombstone is hidden from all
 * reads and retained locally until it is reaped after the 90-day TTL once it
 * has synced — see `reapTombstones` in the sync engine, which mirrors the
 * server's own TTL GC (§11.3). A restored or sent round counts as possibly
 * synced. A never-synced, local-only round has nothing to
 * propagate to, so it is hard-deleted immediately — preserving the MVP's
 * behavior for the pure-local user and avoiding a tombstone that would linger
 * with no account to sync (and reap) it away.
 */
export async function deleteRound(id: string): Promise<void> {
  const round = await db.rounds.get(id)
  if (!round) return
  // A restored round, or one pushed without a reply, may be on the server even
  // though this device holds no version for it: a hard delete would not stick.
  const neverSynced =
    round.version === undefined &&
    (round.owner === undefined || round.owner === 'local') &&
    !round.restored &&
    !round.sent?.length
  if (neverSynced) {
    await db.rounds.delete(id)
    return
  }
  await db.rounds.update(id, { deletedAt: new Date().toISOString(), dirty: 1 })
}
