/**
 * Dexie (IndexedDB) read/write for local-data backups.
 *
 * Thin wrappers over the store that read every table into a backup envelope and
 * merge a parsed backup back in. Validation lives in `@/domain/backup` and the
 * merge rules in `@/domain/restore` (both pure + unit-tested); this file only
 * touches Dexie.
 */
import { db } from './db'
import { accountReady, newRoundOwner } from './accountRepo'
import { getAllCachedCourses } from './coursesRepo'
import { notifyScoresChanged } from './scoreRepo'
import type { Round } from './types'
import { hiddenRounds, isShownTo, viewerId, VIEWER_TABLES } from './visibleRounds'
import {
  type Backup,
  type BackupData,
  buildBackup,
} from '@/domain/backup'
import { mergeCourse, mergeProfile, mergeRound, rehomeManualCourses } from '@/domain/restore'

/**
 * Read all tables and wrap them in a versioned, downloadable backup envelope.
 * Rounds waiting here for another account are left out.
 */
export async function exportBackup(): Promise<Backup> {
  await accountReady()
  const viewer = await viewerId()
  const [courses, rounds, profile] = await Promise.all([
    getAllCachedCourses(),
    db.rounds.filter((r) => isShownTo(viewer, r)).toArray(),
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
  /** Left out, because this device holds that round or course for another account. */
  keptRounds: number
  keptCourses: number
}

/**
 * A round from a file, as the property of whoever is signed in now. Only if the
 * file says the same account owned it do its version and sent marks mean
 * anything: otherwise this account's server has never seen the round, and must be
 * sent it. Null for a delete meant for some other account.
 */
function claim(r: Round, owner: string): Round | null {
  const from = r.owner ?? 'local'
  if (from === owner) {
    return owner === 'local' || r.version !== undefined ? r : { ...r, owner, dirty: 1 }
  }
  if (r.deletedAt) return null
  const claimed: Round = { ...r, owner, dirty: 1 }
  delete claimed.version
  delete claimed.refused
  delete claimed.serverUpdatedAt
  delete claimed.sent
  delete claimed.base
  return claimed
}

/**
 * Merge a validated backup into the local store using the rules in
 * `@/domain/restore`: missing records come back, nothing is replaced by an older
 * copy, and nothing is deleted. Rounds and courses kept here for another account
 * are neither read nor written (PHASE2.md §11.5). Runs in a single transaction so
 * a mid-import failure rolls back cleanly rather than leaving a half-restored
 * store.
 */
export async function importBackup(data: BackupData): Promise<ImportResult> {
  await accountReady()
  const written: string[] = []
  const result = await db.transaction(
    'rw',
    [...VIEWER_TABLES, db.courses, db.profile],
    async () => {
      const result: ImportResult = {
        courses: 0,
        rounds: 0,
        keptNewer: 0,
        unchanged: 0,
        profile: false,
        keptRounds: 0,
        keptCourses: 0,
      }
      const owner = await newRoundOwner()
      const waiting = new Set((await hiddenRounds({ deleted: true })).map((r) => r.id))

      const stored = await db.courses.toArray()
      const known = new Set(stored.map((c) => c.id))
      const visible = new Set((await getAllCachedCourses()).map((c) => c.id))
      const allowed = data.courses.filter((c) => !known.has(c.id) || visible.has(c.id))
      result.keptCourses = data.courses.length - allowed.length
      const { courses, moved } = rehomeManualCourses(stored, allowed)

      for (const incoming of courses) {
        const local = await db.courses.get(incoming.id)
        const write = mergeCourse(local, incoming)
        if (!write) continue
        // What is set aside for an account is this device's, never the file's.
        const next = { ...write, heldFor: local?.heldFor }
        if (!next.heldFor) delete next.heldFor
        await db.courses.put(next)
        result.courses++
      }

      const rows = new Map(
        (await db.rounds.toArray()).filter((r) => !waiting.has(r.id)).map((r) => [r.id, r]),
      )
      const now = new Date().toISOString()
      for (const round of data.rounds) {
        if (waiting.has(round.id)) {
          result.keptRounds++
          continue
        }
        const claimed = claim(round, owner)
        if (!claimed) continue
        const courseId = moved.get(claimed.courseId)
        const incoming = courseId ? { ...claimed, courseId } : claimed
        const merge = mergeRound(incoming, (id) => rows.get(id), now, (id) => waiting.has(id))
        if (!merge) continue
        if (merge.write) {
          rows.set(merge.write.id, merge.write)
          await db.rounds.put(merge.write)
          written.push(merge.write.id)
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
    },
  )
  written.forEach(notifyScoresChanged)
  return result
}
