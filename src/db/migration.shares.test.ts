import 'fake-indexeddb/auto'
import { describe, it, expect } from 'vitest'
import Dexie from 'dexie'

/**
 * The upgrade every device running the shipped app takes: v4 (`shares`) → v5
 * (`prefs`). Separate file from `migration.test.ts` so the `./db` singleton is
 * first imported after this seed (Vitest's per-file isolation).
 *
 * The v4 schema below is a frozen copy of what shipped; do not update it.
 */
const V4_STORES = {
  courses: 'id, lastPlayedDate',
  rounds: 'id, status, date, courseId, dirty, deletedAt',
  profile: 'id',
  syncState: 'id',
  shares: 'id, createdAt',
}

describe('Dexie v4 → v5 upgrade', () => {
  it('keeps rounds, notes and share links, and adds the prefs table', async () => {
    const legacy = new Dexie('golftrax')
    legacy.version(4).stores(V4_STORES)
    await legacy.open()
    await legacy.table('rounds').put({ id: 'r1', status: 'complete', notes: 'windy' })
    await legacy.table('shares').put({ id: 'r1', shareId: 's1', revokeToken: 't' })
    legacy.close()

    const { db } = await import('./db')
    await db.open()

    expect(db.verno).toBe(5)
    expect((await db.rounds.get('r1'))?.notes).toBe('windy')
    expect((await db.shares.get('r1'))?.revokeToken).toBe('t')
    expect(await db.prefs.count()).toBe(0)
  })
})
