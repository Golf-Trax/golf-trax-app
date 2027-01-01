/**
 * Dexie (IndexedDB) read/write for local-data backups.
 *
 * Thin wrappers over the store that read every table into a backup envelope and
 * merge a parsed backup back in. Validation lives in `@/domain/backup` and the
 * merge rules in `@/domain/restore` (both pure + unit-tested); this file only
 * touches Dexie.
 */
import { db } from './db'
import { removeDuplicateRounds } from './duplicates'
import {
  type Backup,
  type BackupData,
  buildBackup,
} from '@/domain/backup'
import { mergeCourse, mergeProfile, mergeRound, rehomeManualCourses } from '@/domain/restore'

/** Read all tables and wrap them in a versioned, downloadable backup envelope. */
export async function exportBackup(): Promise<Backup> {
  const [courses, rounds, profile] = await Promise.all([
    db.courses.toArray(),
    db.rounds.toArray(),
    db.profile.get('profile'),
  ])
  const data: BackupData = { courses, rounds, profile: profile ?? null }
  return buildBackup(data, new Date().toISOString())
}

/** What an import actually did, per table. */
export interface ImportResult {
  courses: number
  /** Rounds written: brought back or updated. */
  rounds: number
  /** Rounds where the device's newer (or saved) copy was kept. */
  keptNewer: number
  /** Rounds already up to date. */
  unchanged: number
  profile: boolean
}

/**
 * Merge a validated backup into the local store using the rules in
 * `@/domain/restore`: missing records come back, nothing is replaced by an older
 * copy, and nothing is deleted. Runs in a single transaction so a mid-import
 * failure rolls back cleanly rather than leaving a half-restored store.
 */
export async function importBackup(data: BackupData): Promise<ImportResult> {
  const result = await mergeBackup(data)
  // Filling in a round can make it say the same as a copy of it.
  await removeDuplicateRounds()
  return result
}

function mergeBackup(data: BackupData): Promise<ImportResult> {
  return db.transaction('rw', db.courses, db.rounds, db.profile, db.syncState, async () => {
    const result: ImportResult = {
      courses: 0,
      rounds: 0,
      keptNewer: 0,
      unchanged: 0,
      profile: false,
    }

    const { courses, moved } = rehomeManualCourses(await db.courses.toArray(), data.courses)

    for (const incoming of courses) {
      const write = mergeCourse(await db.courses.get(incoming.id), incoming)
      if (!write) continue
      await db.courses.put(write)
      result.courses++
    }

    const rows = new Map((await db.rounds.toArray()).map((r) => [r.id, r]))
    const now = new Date().toISOString()
    for (const round of data.rounds) {
      const courseId = moved.get(round.courseId)
      const incoming = courseId ? { ...round, courseId } : round
      const merge = mergeRound(incoming, (id) => rows.get(id), now)
      if (!merge) continue
      if (merge.write) {
        rows.set(merge.write.id, merge.write)
        await db.rounds.put(merge.write)
        result.rounds++
      } else if (merge.outcome === 'keptNewer') {
        result.keptNewer++
      } else {
        result.unchanged++
      }
    }

    if (data.profile) {
      const write = mergeProfile(await db.profile.get('profile'), data.profile)
      if (write) {
        await db.profile.put(write)
        result.profile = true
      }
    }

    // Restored rounds may be behind what the server holds, and the pull cursor
    // may already be past it. Rewind so the next sync re-reads everything.
    // `syncedAt` says how stale the device is and must survive the rewind; state
    // saved without it only has the cursor to go by.
    if (result.rounds) {
      await db.syncState.toCollection().modify((s) => {
        s.syncedAt ??= s.lastPulledTs
        s.lastPulledTs = 0
      })
    }

    return result
  })
}
