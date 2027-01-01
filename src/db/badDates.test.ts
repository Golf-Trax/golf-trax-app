/** Old imports can hold a round whose date is no date. It must not break a screen. */
import 'fake-indexeddb/auto'
import { beforeEach, expect, it } from 'vitest'
import { bucketFor, formatRoundDate, groupRoundsByDate } from '@/domain/history'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { trendSeries } from '@/domain/stats'
import { roundFromSeed } from '@/domain/watchLink'
import { signInAs } from '@/test/account'
import { exportBackup } from './backup'
import { countCourses, getRecentlyPlayed } from './coursesRepo'
import { db } from './db'
import { finalizeRound, getCompletedRounds, getRound } from './roundsRepo'
import type { Round } from './types'

const now = new Date('2026-06-10T12:00:00.000Z')
const day = '2026-06-01T12:00:00.000Z'
const round = (id: string, over: Partial<Round> = {}): Round => ({
  ...roundFromSeed({ ...VECTOR_SEED, id, courseId: 'c' }, day),
  status: 'complete',
  ...over,
})

beforeEach(() => Promise.all(db.tables.map((t) => t.clear())))

it('in another account’s round does not stop the next person’s courses or backup', async () => {
  await db.courses.put({ id: 'c', cachedAt: day, lastPlayedDate: day } as never)
  await db.rounds.bulkAdd([
    round('a-bad', { owner: 'email|a', date: 'soon' }),
    round('b', { owner: 'email|b', date: 'never' }),
  ])
  await signInAs('email|b')
  expect(await getRecentlyPlayed()).toEqual([])
  expect(await countCourses()).toBe(1)
  expect((await exportBackup()).data.rounds.map((r) => r.id)).toEqual(['b'])
})

it('does not break the courses list when it is the course that holds it', async () => {
  await db.courses.bulkPut([
    { id: 'c', cachedAt: day, lastPlayedDate: 7 },
    { id: 'd', cachedAt: day, lastPlayedDate: 'x' },
    { id: 'e', cachedAt: day, lastPlayedDate: day },
  ] as never)
  expect((await getRecentlyPlayed()).map((c) => c.id)).toEqual(['e'])
})

it('does not stop a round being finished', async () => {
  await db.courses.put({ id: 'c', cachedAt: day } as never)
  await db.rounds.add(round('r', { status: 'draft', date: 'soon' }))
  await finalizeRound('r')
  expect((await getRound('r'))?.status).toBe('complete')
})

it('puts the round last in lists, under its own heading, with no date', async () => {
  await db.rounds.bulkAdd([round('bad', { date: 'zzz' }), round('good', { date: day })])
  const rounds = await getCompletedRounds()
  expect(rounds.map((r) => r.id)).toEqual(['good', 'bad'])
  expect(groupRoundsByDate(rounds, now).map((g) => g.label)).toEqual(['Last week', 'No date'])
  expect(bucketFor('zzz', now).key).toBe('undated')
  expect(formatRoundDate('zzz', now)).toBe('No date')
})

it('draws the trend all the same', () => {
  const holes = round('r').holes.map((h) => ({ ...h, score: 5 }))
  expect(trendSeries([round('r', { date: 'zzz', holes })]).map((p) => p.label)).toEqual(['No date'])
})
