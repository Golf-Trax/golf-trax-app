/**
 * Where the rules for not losing rounds meet the score log and the rules for whose
 * rounds a device shows.
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { needsMerge, toSyncPayload } from '@/domain/sync'
import { roundFromSeed } from '@/domain/watchLink'
import { queueRevocations } from '@/sync/shareRevocation'
import { signInAs } from '@/test/account'
import { importBackup } from './backup'
import { db } from './db'
import { updateRoundNotes } from './roundsRepo'
import { enterHoleScore, opsOf, storePulledRound } from './scoreRepo'
import type { Round } from './types'

const A = 'email|a'
const B = 'email|b'
const round = (over: Partial<Round> = {}): Round => ({
  ...roundFromSeed(VECTOR_SEED, '2026-06-01T12:00:00.000Z'),
  status: 'complete',
  owner: A,
  version: 1,
  dirty: 0,
  ...over,
})
const id = VECTOR_SEED.id

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
})

describe('a pulled round that changed here too', () => {
  const newer = (over: Partial<Round>) => toSyncPayload(round({ version: 2, ...over }))

  it('merges scores hole by hole and keeps both notes', async () => {
    await signInAs(A)
    await db.rounds.add(round())
    await updateRoundNotes(id, 'mine')
    await enterHoleScore(id, 1, { score: 5 })
    const theirs = round().holes.map((h, i) => (i === 1 ? { ...h, score: 3 } : h))
    await storePulledRound(newer({ holes: theirs, notes: 'theirs' }), A)

    const merged = await db.rounds.get(id)
    expect(merged?.holes.slice(0, 2).map((h) => h.score)).toEqual([5, 3])
    expect(merged?.notes).toBe('theirs')
    expect((await db.rounds.get(`${id}~1`))?.notes).toBe('mine')
    expect((await opsOf(id)).length).toBeGreaterThan(0)
  })

  it('leaves a restored backup and a card that already agrees to the copy rules', () => {
    const local = round({ dirty: 1, holes: round().holes.map((h) => ({ ...h, score: 4 })) })
    const other = newer({ notes: 'theirs' })
    expect(needsMerge(local, other)).toBe(true)
    expect(needsMerge({ ...local, restored: 1 }, other)).toBe(false)
    expect(needsMerge(local, toSyncPayload({ ...local, version: 2 }))).toBe(false)
  })
})

describe('importing while a round of someone else waits here', () => {
  it('neither overwrites it nor reuses its id for a copy', async () => {
    await signInAs(B)
    const waiting = round({ id: `${id}~1`, notes: 'theirs, waiting', dirty: 1 })
    await db.rounds.bulkAdd([round({ owner: 'local', version: undefined, notes: 'device' }), waiting])
    const holes = round().holes.map((h) => ({ ...h, score: 4 }))
    await db.rounds.update(id, { holes: round().holes.map((h) => ({ ...h, score: 5 })) })

    await importBackup({
      courses: [],
      profile: null,
      rounds: [round({ owner: 'local', notes: 'backup', holes, updatedAt: '2026-07-01T00:00:00.000Z' })],
    })

    expect(await db.rounds.get(`${id}~1`)).toEqual(waiting)
    expect((await db.rounds.get(`${id}~2`))?.notes).toBe('backup')
  })
})

describe('taking down links when an account is deleted', () => {
  it('includes the links to earlier versions of a card', async () => {
    await db.shares.add({
      id,
      shareId: 'new',
      revokeToken: 'n',
      previous: [{ shareId: 'old', revokeToken: 'o' }],
    } as never)
    await queueRevocations()
    expect((await db.linkState.toArray()).map((r) => r.id).sort()).toEqual([
      'revoke:new',
      'revoke:old',
    ])
  })
})
