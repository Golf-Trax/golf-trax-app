/**
 * Dexie (IndexedDB) read/write for local-data backups.
 *
 * Thin wrappers over the store that read every table into a backup envelope and
 * merge a parsed backup back in. All validation/serialization lives in
 * `@/domain/backup` (pure + unit-tested); this file only touches Dexie.
 */
import { db } from './db'
import { accountReady, newRoundOwner } from './accountRepo'
import { getAllCachedCourses } from './coursesRepo'
import type { Round } from './types'
import { hiddenRounds, isShownTo, viewerId, VIEWER_TABLES } from './visibleRounds'
import {
  type Backup,
  type BackupData,
  buildBackup,
} from '@/domain/backup'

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

/** Number of records written per table during an import. */
export interface ImportResult {
  courses: number
  rounds: number
  profile: boolean
  /** Left out, because this device holds that round or course for another account. */
  keptRounds: number
  keptCourses: number
}

/**
 * A round from a file, as the property of whoever is signed in now. Only if the
 * file says the same account owned it does its version mean anything: otherwise
 * this account's server has never seen the round, and must be sent it. Null for a
 * delete meant for some other account.
 */
function claim(r: Round, owner: string): Round | null {
  const from = r.owner ?? 'local'
  if (from === owner && (owner === 'local' || r.version !== undefined)) return r
  if (r.deletedAt) return null
  const claimed: Round = { ...r, owner, dirty: 1 }
  delete claimed.version
  delete claimed.refused
  delete claimed.serverUpdatedAt
  return claimed
}

/**
 * Merge a validated backup into the local store. Existing records with the same
 * key are overwritten (bulkPut); records only present locally are left intact,
 * so importing a backup restores lost data without deleting anything the user
 * has added since. Runs in a single transaction so a mid-import failure rolls
 * back cleanly rather than leaving a half-restored store.
 */
export async function importBackup(data: BackupData): Promise<ImportResult> {
  await accountReady()
  return db.transaction('rw', [...VIEWER_TABLES, db.courses, db.profile], async () => {
    const owner = await newRoundOwner()
    const waiting = new Set((await hiddenRounds({ deleted: true })).map((r) => r.id))
    const stored = new Map((await db.courses.toArray()).map((c) => [c.id, c]))
    const visible = new Set((await getAllCachedCourses()).map((c) => c.id))
    const courses = data.courses
      .filter((c) => !stored.has(c.id) || visible.has(c.id))
      .map((c) => ({ ...c, heldFor: stored.get(c.id)?.heldFor }))
    const rounds = data.rounds
      .filter((r) => !waiting.has(r.id))
      .map((r) => claim(r, owner))
      .filter((r): r is Round => r !== null)
    if (courses.length) await db.courses.bulkPut(courses)
    if (rounds.length) await db.rounds.bulkPut(rounds)
    if (data.profile) await db.profile.put(data.profile)
    return {
      courses: courses.length,
      rounds: rounds.length,
      profile: Boolean(data.profile),
      keptRounds: data.rounds.filter((r) => waiting.has(r.id)).length,
      keptCourses: data.courses.length - courses.length,
    }
  })
}
