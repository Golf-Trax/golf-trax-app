// fake-indexeddb must be installed before the Dexie singleton is imported.
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from './db'
import { exportBackup, importBackup } from './backup'
import { signInAs } from '@/test/account'
import { deleteRound, getRound, getCompletedRounds } from './roundsRepo'
import { parseBackup, type BackupData } from '@/domain/backup'
import type { CachedCourse, Round } from './types'

function round(overrides: Partial<Round> = {}): Round {
  return {
    id: 'r1',
    courseId: '1',
    courseName: 'Pine Ridge',
    clubName: 'Pine Ridge GC',
    gender: 'male',
    teeName: 'Blue',
    roundLength: '18',
    status: 'complete',
    date: '2026-07-01T12:00:00.000Z',
    holes: [{ holeNumber: 1, par: 4, handicap: 5, yardage: 400, score: 5 }],
    updatedAt: '2026-07-01T14:00:00.000Z',
    dirty: 0,
    owner: 'local',
    ...overrides,
  }
}

const OLD = '2026-07-01T14:00:00.000Z'
const NEW = '2026-07-05T14:00:00.000Z'

const data = (d: Partial<BackupData>): BackupData => ({
  courses: [],
  rounds: [],
  profile: null,
  ...d,
})

beforeEach(async () => {
  await Promise.all([db.rounds.clear(), db.courses.clear(), db.profile.clear(), db.syncState.clear(), db.linkState.clear()])
})

describe('importBackup never replaces newer data', () => {
  it('keeps a newer round and its note', async () => {
    await db.rounds.add(round({ updatedAt: NEW, notes: 'new note' }))
    const result = await importBackup(data({ rounds: [round({ updatedAt: OLD, notes: 'old' })] }))
    expect((await getRound('r1'))?.notes).toBe('new note')
    expect(result).toMatchObject({ rounds: 0, keptNewer: 1 })
  })

  it('applies a newer backup copy, marking it dirty and keeping sync bookkeeping', async () => {
    await db.rounds.add(round({ version: 4, owner: 'auth0|a', notes: 'mine' }))
    await importBackup(data({ rounds: [round({ updatedAt: NEW, version: 2, owner: 'local' })] }))
    const r = await getRound('r1')
    expect(r).toMatchObject({ updatedAt: NEW, version: 4, owner: 'auth0|a', dirty: 1 })
    // The backup copy never had a note, so the device's survives.
    expect(r?.notes).toBe('mine')
  })

  it('never puts a draft copy over a saved round', async () => {
    await db.rounds.add(round())
    await importBackup(data({ rounds: [round({ status: 'draft', updatedAt: NEW })] }))
    expect((await getRound('r1'))?.status).toBe('complete')
  })

  it('treats a legacy round without updatedAt as old', async () => {
    await db.rounds.add(round({ notes: 'edited' }))
    const legacy: Record<string, unknown> = { ...round({ notes: 'legacy' }) }
    delete legacy.updatedAt
    const { backup } = parseBackup(
      JSON.stringify({ app: 'golftrax', schemaVersion: 1, data: { rounds: [legacy] } }),
    )
    await importBackup(backup.data)
    expect((await getRound('r1'))?.notes).toBe('edited')
  })

  it('brings back a never-synced deleted round', async () => {
    await db.rounds.add(round())
    const backup = await exportBackup()
    await deleteRound('r1')
    await importBackup(backup.data)
    expect(await getRound('r1')).toBeDefined()
  })

  it('brings back a synced-and-deleted round under a new id, once', async () => {
    // A round of an account is only here while that account is (PHASE2.md §11.5).
    await signInAs('auth0|a')
    await db.rounds.add(round({ version: 1, owner: 'auth0|a' }))
    const backup = await exportBackup()
    await deleteRound('r1')
    await importBackup(backup.data)
    await importBackup(backup.data)
    const live = await getCompletedRounds()
    expect(live.map((r) => r.id)).toEqual(['r1~1'])
    expect(live[0]).toMatchObject({ dirty: 1, owner: 'auth0|a' })
    expect(live[0].version).toBeUndefined()
    // The delete itself is still pending for the server.
    expect((await db.rounds.get('r1'))?.deletedAt).toBeDefined()
  })

  it('does not delete a live round because the backup holds a tombstone', async () => {
    await db.rounds.add(round())
    await importBackup(data({ rounds: [round({ updatedAt: NEW, deletedAt: NEW })] }))
    expect(await getRound('r1')).toBeDefined()
  })

  it('keeps newer courses and profile', async () => {
    const course = (cachedAt: string, club_name: string) =>
      ({ id: '1', club_name, cachedAt }) as CachedCourse
    await db.courses.put(course(NEW, 'new'))
    await db.profile.put({ id: 'profile', name: 'new', updatedAt: NEW })
    await importBackup(
      data({
        courses: [course(OLD, 'old')],
        profile: { id: 'profile', name: 'old', updatedAt: OLD },
      }),
    )
    expect((await db.courses.get('1'))?.club_name).toBe('new')
    expect((await db.profile.get('profile'))?.name).toBe('new')
  })
})

describe('restore order and follow-up edits', () => {
  const live = async () => (await db.rounds.toArray()).filter((r) => !r.deletedAt)

  it('still applies a newer backup after an older one has brought back a note', async () => {
    await db.rounds.add(round({ updatedAt: '2026-07-03T00:00:00.000Z' }))
    await importBackup(data({ rounds: [round({ updatedAt: OLD, notes: 'windy' })] }))
    const later = round({ updatedAt: NEW, notes: 'windy', teeName: 'White' })
    await importBackup(data({ rounds: [later] }))
    expect(await getRound('r1')).toMatchObject({ teeName: 'White', updatedAt: NEW })
  })

  it('does not mark a round with unpushed edits as restored for a note alone', async () => {
    await db.rounds.add(round({ updatedAt: NEW, dirty: 1, version: 1, owner: 'auth0|a' }))
    await importBackup(data({ rounds: [round({ notes: 'windy' })] }))
    expect((await getRound('r1'))?.restored).toBeUndefined()
  })

  it('keeps a delete made straight after a restore as a delete to sync', async () => {
    // The backup may predate the first sync, so the server can already hold this.
    await importBackup(data({ rounds: [round()] }))
    await deleteRound('r1')
    expect((await db.rounds.get('r1'))?.deletedAt).toBeDefined()
  })

  it('remembers what was pushed when a newer backup replaces a round', async () => {
    await db.rounds.add(round({ dirty: 1, sent: [OLD] }))
    await importBackup(data({ rounds: [round({ updatedAt: NEW })] }))
    expect((await getRound('r1'))?.sent).toEqual([OLD])
  })

  it('does not bring back an original whose identical restored copy is here', async () => {
    await db.rounds.add(round({ id: 'r1~1' }))
    await importBackup(data({ rounds: [round()] }))
    expect((await live()).map((r) => r.id)).toEqual(['r1~1'])
  })

  it('still brings back an original that differs from its copy', async () => {
    await db.rounds.add(round({ id: 'r1~1', notes: 'changed' }))
    await importBackup(data({ rounds: [round()] }))
    expect(await live()).toHaveLength(2)
  })

  it('keeps the freshness of a sync state saved without syncedAt', async () => {
    await db.syncState.put({ id: 'sync', userId: 'auth0|a', lastPulledTs: 123 })
    await importBackup(data({ rounds: [round()] }))
    expect(await db.syncState.get('sync')).toMatchObject({ lastPulledTs: 0, syncedAt: 123 })
  })
})

describe('restoring hand-entered courses', () => {
  const manual = (club_name: string, id = 'manual-1') =>
    ({ id, club_name, course_name: '', cachedAt: OLD, isManual: true }) as CachedCourse

  it('brings back a course whose id another course has since taken', async () => {
    await db.courses.put(manual('New Place'))
    const backup = data({ courses: [manual('Old Place')], rounds: [round({ courseId: 'manual-1' })] })
    await importBackup(backup)
    await importBackup(backup)
    const courses = await db.courses.toArray()
    expect(courses.map((c) => [c.id, c.club_name])).toEqual([
      ['manual-1', 'New Place'],
      ['manual-2', 'Old Place'],
    ])
    expect((await getRound('r1'))?.courseId).toBe('manual-2')
  })
})

describe('backups from the old app', () => {
  it('keeps a round whose course listed no handicap or yardage', () => {
    const r = { ...round(), holes: [{ holeNumber: 1, par: 4, score: 5 }] }
    const { backup, skipped } = parseBackup(
      JSON.stringify({ app: 'golftrax', schemaVersion: 1, data: { rounds: [r] } }),
    )
    expect(skipped.rounds).toBe(0)
    expect(backup.data.rounds[0].holes[0]).toEqual({
      holeNumber: 1,
      par: 4,
      handicap: 0,
      yardage: 0,
      score: 5,
    })
  })
})

describe('deleting a round the server may already hold', () => {
  it('leaves a tombstone when a push went unanswered', async () => {
    await db.rounds.add(round({ sent: [OLD], dirty: 1 }))
    await deleteRound('r1')
    expect((await db.rounds.get('r1'))?.deletedAt).toBeDefined()
  })
})

describe('restoring never loses what was entered here', () => {
  const holes = (first?: number, second?: number) =>
    [first, second].map((score, i) => ({
      holeNumber: i + 1,
      par: 4,
      handicap: i + 1,
      yardage: 400,
      ...(score === undefined ? {} : { score }),
    }))
  const all = async () =>
    (await db.rounds.toArray())
      .filter((r) => !r.deletedAt)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => [r.id, r.holes.map((h) => h.score ?? null), r.notes])

  it.each(['draft', 'complete'] as const)(
    'keeps both when a newer %s copy lacks a score entered here, once',
    async (status) => {
      await db.rounds.add(round({ status, dirty: 1, holes: holes(5) }))
      const theirs = data({
        rounds: [round({ status, updatedAt: NEW, holes: holes(undefined, 4) })],
      })
      await importBackup(theirs)
      await importBackup(theirs)
      expect(await all()).toEqual([
        ['r1', [5, null], undefined],
        ['r1~1', [null, 4], undefined],
      ])
    },
  )

  it('updates the kept copy from a later backup of the same phone', async () => {
    await db.rounds.add(round({ dirty: 1, holes: holes(5) }))
    await importBackup(data({ rounds: [round({ updatedAt: NEW, holes: holes(undefined, 4) })] }))
    const later = round({ updatedAt: '2026-07-06T00:00:00.000Z', holes: holes(6, 4) })
    await importBackup(data({ rounds: [later] }))
    await importBackup(data({ rounds: [later] }))
    expect(await all()).toEqual([
      ['r1', [5, null], undefined],
      ['r1~1', [6, 4], undefined],
    ])
  })

  it('does not drop the incoming round because its copy id holds another', async () => {
    await db.rounds.bulkAdd([
      round({ dirty: 1, holes: holes(5) }),
      round({ id: 'r1~1', holes: holes(7), updatedAt: '2026-07-09T00:00:00.000Z' }),
    ])
    const theirs = data({ rounds: [round({ updatedAt: NEW, holes: holes(undefined, 4) })] })
    await importBackup(theirs)
    await importBackup(theirs)
    expect((await all()).map((r) => r[1])).toEqual([
      [5, null],
      [7, null],
      [null, 4],
    ])
  })

  it('does not drop it for a deleted row under the copy id either', async () => {
    await db.rounds.bulkAdd([
      round({ dirty: 1, holes: holes(5) }),
      round({
        id: 'r1~1',
        holes: holes(7),
        updatedAt: '2026-07-09T00:00:00.000Z',
        deletedAt: '2026-07-09T00:00:00.000Z',
      }),
    ])
    await importBackup(data({ rounds: [round({ updatedAt: NEW, holes: holes(undefined, 4) })] }))
    expect((await all()).map((r) => [r[0], r[1]])).toEqual([
      ['r1', [5, null]],
      ['r1~2', [null, 4]],
    ])
  })

  it('restores the backup, not another copy deleted since under the next id', async () => {
    const gone = { deletedAt: '2026-07-09T00:00:00.000Z', version: 1 }
    await db.rounds.bulkAdd([
      round({ ...gone, holes: holes(5) }),
      round({ ...gone, id: 'r1~1', holes: holes(7), updatedAt: '2026-07-09T00:00:00.000Z' }),
    ])
    await importBackup(data({ rounds: [round({ updatedAt: NEW, holes: holes(undefined, 4) })] }))
    expect((await all()).map((r) => [r[0], r[1]])).toEqual([['r1~2', [null, 4]]])
  })

  it('brings in a different copy that shares an id, even if it is older', async () => {
    await db.rounds.add(round({ id: 'r1~1', holes: holes(7), updatedAt: NEW }))
    const theirs = data({ rounds: [round({ id: 'r1~1', holes: holes(undefined, 4) })] })
    await importBackup(theirs)
    await importBackup(theirs)
    expect(await all()).toEqual([
      ['r1~1', [7, null], undefined],
      ['r1~2', [null, 4], undefined],
    ])
  })

  it('leaves unpushed edits able to survive a newer server copy', async () => {
    await db.rounds.add(round({ dirty: 1, version: 1, owner: 'auth0|a', holes: holes(5) }))
    await importBackup(data({ rounds: [round({ updatedAt: NEW, holes: holes(5, 4) })] }))
    expect((await getRound('r1'))?.restored).toBeUndefined()
  })

  it('does not carry a refusal over to the device it is restored on', async () => {
    const { backup } = parseBackup(
      JSON.stringify({
        app: 'golftrax',
        schemaVersion: 1,
        data: { rounds: [round({ refused: 1 })] },
      }),
    )
    await importBackup(backup.data)
    expect((await getRound('r1'))?.refused).toBeUndefined()
  })
})
