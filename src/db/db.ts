/**
 * Dexie (IndexedDB) database — the sole data store for the MVP.
 *
 * Tables:
 *  - courses: cached GolfCourseAPI course objects, keyed by API id.
 *  - rounds:  all rounds including in-progress drafts, keyed by uuid.
 *  - profile: single local profile row.
 */
import Dexie, { type EntityTable, type Table } from 'dexie'
import type { CachedCourse, LinkState, Round, Profile, SyncState, ShareRecord } from './types'
import type { ScoreOp } from '@/domain/scoreOps'

export class GolfTraxDB extends Dexie {
  courses!: EntityTable<CachedCourse, 'id'>
  rounds!: EntityTable<Round, 'id'>
  profile!: EntityTable<Profile, 'id'>
  syncState!: EntityTable<SyncState, 'id'>
  shares!: EntityTable<ShareRecord, 'id'>
  /** Keyed by [round+id]: base op ids repeat across rounds. */
  scoreOps!: Table<ScoreOp, [string, string]>
  linkState!: EntityTable<LinkState, 'id'>

  constructor() {
    // Strict: a score reported saved has been flushed, so it survives a battery
    // dying a moment later. The default lets the OS hold it in memory.
    super('golftrax', { chromeTransactionDurability: 'strict' })
    // Only indexed fields are listed; non-indexed fields still persist.
    this.version(1).stores({
      courses: 'id, lastPlayedDate',
      rounds: 'id, status, date, courseId',
      profile: 'id',
    })
    // v2 (Phase 2 sync): index `dirty` (the push query is
    // `where('dirty').equals(1)`) and `deletedAt` (find/exclude tombstones);
    // add the singleton `syncState` table. The upgrade backfills existing
    // rounds so every persisted row carries the sync bookkeeping the engine
    // relies on: `dirty = 0` (already synced/at rest) and `owner = 'local'`
    // (pre-account; adopted by an account on first push — PHASE2.md §5.2, §11.5).
    // `deletedAt`/`version`/`serverUpdatedAt` stay unset (never-synced rows).
    this.version(2)
      .stores({
        courses: 'id, lastPlayedDate',
        rounds: 'id, status, date, courseId, dirty, deletedAt',
        profile: 'id',
        syncState: 'id',
      })
      .upgrade(async (tx) => {
        await tx
          .table('rounds')
          .toCollection()
          .modify((r: Round) => {
            if (r.dirty === undefined) r.dirty = 0
            if (r.owner === undefined) r.owner = 'local'
          })
      })
    // v3: course ids are opaque STRINGS. Older data stored manual courses under
    // a numeric primary key (`-1`, `-2`, …) and rounds referenced them by number.
    // IndexedDB keys are type-sensitive, so a string route param / lookup would
    // never match a numeric key — restamp every numeric id as its string form
    // (a course primary key can't be modified in place, so delete + re-put).
    this.version(3)
      .stores({
        courses: 'id, lastPlayedDate',
        rounds: 'id, status, date, courseId, dirty, deletedAt',
        profile: 'id',
        syncState: 'id',
      })
      .upgrade(async (tx) => {
        const courses = tx.table('courses')
        const numericId = await courses.filter((c) => typeof c.id === 'number').toArray()
        for (const c of numericId) {
          await courses.delete(c.id)
          await courses.put({ ...c, id: String(c.id) })
        }
        await tx
          .table('rounds')
          .toCollection()
          .modify((r: { courseId: unknown }) => {
            if (typeof r.courseId === 'number') r.courseId = String(r.courseId)
          })
      })
    // v4: `shares` — published share links, keyed by roundId so re-sharing a
    // round reuses its link. No `.upgrade()`: a brand-new empty store needs no
    // backfill (v2 adding `syncState` is the precedent). Shares are local-only
    // and never sync, which is exactly why they live here rather than as fields
    // on `Round`.
    this.version(4).stores({
      courses: 'id, lastPlayedDate',
      rounds: 'id, status, date, courseId, dirty, deletedAt',
      profile: 'id',
      syncState: 'id',
      shares: 'id, createdAt',
    })
    // v5: `scoreOps` — the phone/watch operation log that `Round.holes` is a view
    // of (docs/MOBILE.md) — and `linkState`. Existing rounds need no backfill:
    // `explainRound` derives their ops on first use. Device-local; never synced.
    this.version(5).stores({
      courses: 'id, lastPlayedDate',
      rounds: 'id, status, date, courseId, dirty, deletedAt',
      profile: 'id',
      syncState: 'id',
      shares: 'id, createdAt',
      scoreOps: '[round+id], round',
      linkState: 'id',
    })
  }
}

export const db = new GolfTraxDB()
