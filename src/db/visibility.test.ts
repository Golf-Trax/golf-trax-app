/**
 * Whose rounds the device shows (PHASE2.md §11.5): those of whoever is signed in,
 * and those nobody was signed in for. Anyone else's wait, untouched and unmentioned.
 */
import 'fake-indexeddb/auto'
import { liveQuery } from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { enterScore } from '@/domain/scoreOps'
import { roundFromSeed } from '@/domain/watchLink'
import { useActiveRound } from '@/store/activeRound'
import { signInAs } from '@/test/account'
import { exportBackup, importBackup } from './backup'
import { getAllCachedCourses, getRecentlyPlayed } from './coursesRepo'
import { db } from './db'
import {
  countHiddenRounds,
  countRounds,
  deleteRound,
  finalizeRound,
  getCompletedRounds,
  getDraftRounds,
  getRound,
  getRoundOps,
  hasAnyRound,
  updateHoleInRound,
  updateRoundNotes,
} from './roundsRepo'
import { startLink } from '@/watch/link'
import { buildPhoneMessage, enterHoleScore, finishScoredRound, receiveWatchMessage } from './scoreRepo'
import type { Round } from './types'

const A = 'email|a'
const B = 'email|b'
const now = new Date().toISOString()
const NAMES = { club_name: VECTOR_SEED.clubName, course_name: VECTOR_SEED.courseName }
const round = (id: string, over: Partial<Round> = {}): Round => ({
  ...roundFromSeed({ ...VECTOR_SEED, id }, now),
  date: now,
  owner: A,
  dirty: 1,
  ...over,
})
const ids = (rounds: { id: string }[]) => rounds.map((r) => r.id).sort()
const shown = async () => ids([...(await getDraftRounds()), ...(await getCompletedRounds())])
const put = (id: string, value: string) => db.linkState.put({ id, value, at: 1 })

beforeEach(async () => {
  useActiveRound.getState().clear()
  await Promise.all(db.tables.map((t) => t.clear()))
})
afterEach(() => vi.unstubAllGlobals())

describe('with someone else signed in, a waiting round', () => {
  beforeEach(async () => {
    await db.courses.bulkPut([
      { id: 'hers', cachedAt: now, lastPlayedDate: now },
      { id: '-1', cachedAt: now, lastPlayedDate: now, isManual: true, ...NAMES },
      { id: 'both', cachedAt: now, lastPlayedDate: now },
    ] as never)
    await db.rounds.bulkAdd([
      round('a-draft', { courseId: 'hers' }),
      round('a-done', { courseId: '-1', status: 'complete' }),
      round('a-both', { courseId: 'both', status: 'complete' }),
      round('b-done', { owner: B, courseId: 'both', status: 'complete', date: '2026-01-01T00:00:00.000Z' }),
      round('nobody', { owner: 'local', courseId: 'x' }),
    ])
    await signInAs(B)
  })

  it('is in no list or count', async () => {
    expect(await shown()).toEqual(['b-done', 'nobody'])
    expect(await countRounds()).toBe(2)
    expect(await countHiddenRounds()).toBe(3)
    await db.rounds.bulkDelete(['b-done', 'nobody'])
    expect(await hasAnyRound()).toBe(false)
  })

  it('cannot be opened, resumed or read by its address', async () => {
    expect(await getRound('a-draft')).toBeUndefined()
    expect(await getRoundOps('a-draft')).toEqual([])
    await useActiveRound.getState().load('a-draft')
    expect(useActiveRound.getState()).toMatchObject({ status: 'not-found', round: null })
  })

  it('cannot be changed', async () => {
    const before = await db.rounds.toArray()
    await expect(enterHoleScore('a-draft', 1, { score: 4 })).rejects.toThrow('not found')
    await expect(updateHoleInRound('a-done', 0, { score: 4 })).rejects.toThrow('not found')
    await expect(finishScoredRound('a-draft')).rejects.toThrow('not found')
    await expect(finalizeRound('a-draft')).rejects.toThrow('not found')
    await updateRoundNotes('a-done', 'mine now')
    await deleteRound('a-done')
    await deleteRound('a-draft')
    expect(await db.rounds.toArray()).toEqual(before)
    expect(await db.linkState.get('gone:a-draft')).toBeUndefined()
  })

  it('is not exported, nor overwritten by an import', async () => {
    const { data } = await exportBackup()
    expect(ids(data.rounds)).toEqual(['b-done', 'nobody'])
    expect(JSON.stringify(data)).not.toContain('"-1"')
    expect(data.courses.find((c) => c.id === 'hers')?.lastPlayedDate).toBeUndefined()
    const theirs = { id: '-1', cachedAt: now, club_name: 'Other' } as never
    expect(
      await importBackup({ courses: [theirs], rounds: [round('a-done', { owner: B }), round('new')], profile: null }),
    ).toMatchObject({ rounds: 1, courses: 0, keptRounds: 1, keptCourses: 1 })
    expect((await db.courses.get('-1'))?.club_name).toBe(NAMES.club_name)
    expect((await db.rounds.get('a-done'))?.owner).toBe(A)
  })

  it('does not show through the courses played', async () => {
    expect(ids(await getRecentlyPlayed())).toEqual(['both'])
    expect((await getRecentlyPlayed())[0].lastPlayedDate).toBe('2026-01-01T00:00:00.000Z')
    expect(ids(await getAllCachedCourses())).toEqual(['both', 'hers'])
    await signInAs(A)
    expect(ids(await getRecentlyPlayed())).toEqual(['-1', 'both', 'hers'])
  })

  it('is not sent to the watch, nor called gone, and takes in its owner’s late scores', async () => {
    await put('gone:a-draft', 'a-draft') // deleted once, then restored
    const message = await buildPhoneMessage('a-draft', Date.now(), new Set(['a-done']))
    expect(message.rounds.map((r) => r.seed.id).sort()).toEqual(['b-done', 'nobody'])
    expect(message.active).toBe('nobody')
    expect(message.gone).toEqual([])

    const seed = { ...VECTOR_SEED, id: 'a-draft' }
    const ctx = { device: 'w-00000002', now: 1, newId: () => 'f'.repeat(16) }
    const ops = enterScore([], 'a-draft', 1, { score: 6 }, ctx)
    await receiveWatchMessage(
      JSON.stringify({ v: 1, kind: 'watch', device: 'w-00000002', sentAt: 1, rounds: [{ seed, ops }] }),
    )
    expect(await getRound('a-draft')).toBeUndefined()
    await signInAs(A)
    expect((await getRound('a-draft'))?.holes[0].score).toBe(6)
  })
})

describe('with nobody signed in, its rounds show if', () => {
  beforeEach(() => db.rounds.bulkAdd([round('a'), round('b', { owner: B }), round('l', { owner: 'local' })]))

  it('they are the last account’s, whose sign-in was lost', async () => {
    await put('lastAccount', JSON.stringify({ userId: A, email: null }))
    expect(await shown()).toEqual(['a', 'l'])
    await db.linkState.clear()
    await db.syncState.put({ id: 'sync', userId: B, lastPulledTs: 0 })
    expect(await shown()).toEqual(['b', 'l'])
  })

  it('nothing at all is recorded, as after a phone loses its database: the newest round’s owner', async () => {
    await db.rounds.update('b', { updatedAt: '2099-01-01T00:00:00.000Z' })
    expect(await shown()).toEqual(['b', 'l'])
    expect(await hasAnyRound()).toBe(true)
  })

  it('but not after someone signed out', async () => {
    await put('askAgain', '1')
    expect(await shown()).toEqual(['l'])
  })
})

it('never hides a round from its owner, or a local one from anybody, in any state', async () => {
  const owners = [A, B, 'email|c']
  const local = ['local', undefined, ''].map((owner, i) => round(`local-${i}`, { owner }))
  await db.rounds.bulkAdd([...local, ...owners.flatMap((o) => [
    round(`${o}-draft`, { owner: o }),
    round(`${o}-done`, { owner: o, status: 'complete' }),
    round(`${o}-refused`, { owner: o, status: 'complete', dirty: 0, refused: 1 }),
  ])])
  const localIds = ids(local)
  for (const account of [null, ...owners]) {
    for (const last of [null, ...owners]) {
      for (const synced of [null, ...owners]) {
        for (const ask of [false, true]) {
          await db.linkState.clear()
          if (account) await signInAs(account)
          if (last) await put('lastAccount', JSON.stringify({ userId: last, email: null }))
          if (ask) await put('askAgain', '1')
          await db.syncState.put({ id: 'sync', userId: synced, lastPulledTs: 0 })
          const seen = await shown()
          expect(seen).toEqual(expect.arrayContaining(localIds))
          const whose = new Set(seen.filter((id) => !localIds.includes(id)).map((id) => id.split('-')[0]))
          expect(whose.size).toBeLessThanOrEqual(1) // never two people's at once
          if (account) expect([...whose]).toEqual([account])
          expect((await countRounds()) + (await countHiddenRounds())).toBe(12)
        }
      }
    }
  }
  for (const owner of owners) {
    await signInAs(owner)
    expect(await shown()).toEqual([...localIds, `${owner}-done`, `${owner}-draft`, `${owner}-refused`].sort())
  }
})

describe('a list on screen', () => {
  async function follow(check: (next: () => Promise<string[]>) => Promise<void>) {
    const seen: string[][] = []
    const sub = liveQuery(shown).subscribe((v) => void seen.push(v))
    let read = 0
    const next = async () => {
      await vi.waitFor(() => expect(seen.length).toBeGreaterThan(read))
      read = seen.length
      return seen[read - 1]
    }
    try {
      await check(next)
    } finally {
      sub.unsubscribe()
    }
  }

  it('follows the account, and the round being entered with it', async () => {
    await db.rounds.bulkAdd([round('a'), round('b', { owner: B })])
    await signInAs(A)
    await useActiveRound.getState().load('a')
    await follow(async (next) => {
      expect(await next()).toEqual(['a'])
      await signInAs(B)
      expect(await next()).toEqual(['b'])
    })
    await vi.waitFor(() => expect(useActiveRound.getState().round).toBeNull())
  })

  it('is right from the first answer while an older version’s sign-in is being moved', async () => {
    vi.resetModules()
    const user = '@@auth0spajs@@::web::@@user@@'
    const storage = Object.defineProperties(
      { [user]: JSON.stringify({ decodedToken: { user: { sub: A } } }) } as Record<string, unknown>,
      {
        getItem: { value: (k: string) => (storage[k] as string) ?? null },
        removeItem: { value: (k: string) => delete storage[k] },
      },
    )
    vi.stubGlobal('localStorage', storage)
    const fresh = await import('./roundsRepo')
    const { db: freshDb } = await import('./db')
    await freshDb.rounds.bulkAdd([round('a'), round('b', { owner: B })])
    await put('askAgain', '1')
    const seen: string[][] = []
    const sub = liveQuery(async () => ids(await fresh.getDraftRounds())).subscribe((v) => void seen.push(v))
    await vi.waitFor(() => expect(seen).toEqual([['a']]))
    const account = (userId: string) =>
      freshDb.linkState.put({ id: 'account', value: JSON.stringify({ userId }), at: 1 })
    await account(B)
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(['b']))
    sub.unsubscribe()
  })

  it('goes to the watch again, without the last person’s rounds', async () => {
    await db.rounds.bulkAdd([round('a'), round('b', { owner: B })])
    await signInAs(A)
    const sent: string[][] = []
    const link = await startLink({
      publish: async ({ message }) => {
        sent.push((JSON.parse(message) as { rounds: { seed: { id: string } }[] }).rounds.map((r) => r.seed.id))
      },
      pending: async () => ({ messages: [] }),
      done: async () => {},
      addListener: async () => ({ remove: async () => {} }),
    })
    await vi.waitFor(() => expect(sent.at(-1)).toEqual(['a']))
    await new Promise((done) => setTimeout(done, 50))
    await signInAs(B)
    await vi.waitFor(() => expect(sent.at(-1)).toEqual(['b']))
    await link.stop()
  })
})
