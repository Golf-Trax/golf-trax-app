import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIXTURE_MAP, FIXTURE_ROW } from '@/test/courseMapFixture'
import type { ApiCourse } from '@/api/types'

vi.mock('@/course-maps/config', () => ({
  courseMapsUrl: 'https://maps.test',
  areCourseMapsConfigured: true,
}))

import { GolfTraxDB, db } from './db'
import { ensureCourseMap, getCourseMapRecord, picksFor, saveGreenPick } from './courseMapsRepo'

const course: ApiCourse = {
  id: 'abc',
  club_name: 'Sample Hollow Golf Course',
  course_name: 'Sample Hollow',
  location: { address: '', city: '', state: 'KS', country: '', latitude: 39.501, longitude: -98.5 },
  tees: { male: [], female: [] },
}
const DAY = 86_400_000
const NOW = Date.parse('2026-06-01T00:00:00Z')

/** Serve files by path; a number is an HTTP status, an absent path is a 404. */
function serve(files: Record<string, unknown>) {
  const mock = vi.fn(async (url: string) => {
    const body = files[url.replace('https://maps.test/', '')]
    const status = typeof body === 'number' ? body : body === undefined ? 404 : 200
    return { ok: status === 200, status, json: async () => body }
  })
  vi.stubGlobal('fetch', mock)
  return mock
}
const ONLINE = { 'idx/39_-99.json': [FIXTURE_ROW], 'maps/made-up-1.json': FIXTURE_MAP }

beforeEach(() => db.courseMaps.clear())
afterEach(() => vi.unstubAllGlobals())

describe('ensureCourseMap', () => {
  it('finds, downloads and keeps the map, then leaves the network alone', async () => {
    const fetched = serve(ONLINE)
    await Promise.all([ensureCourseMap(course, NOW), ensureCourseMap(course, NOW)])
    expect((await getCourseMapRecord('abc'))?.file).toEqual(FIXTURE_MAP)
    await ensureCourseMap(course, NOW + DAY)
    expect(fetched).toHaveBeenCalledTimes(2)
  })

  it('remembers that there is no map, and asks again after a week', async () => {
    const fetched = serve({})
    await ensureCourseMap(course, NOW)
    expect(await getCourseMapRecord('abc')).toMatchObject({ id: 'abc' })
    await ensureCourseMap(course, NOW + 6 * DAY)
    expect(fetched).toHaveBeenCalledTimes(1)
    serve(ONLINE)
    await ensureCourseMap(course, NOW + 8 * DAY)
    expect((await getCourseMapRecord('abc'))?.file?.id).toBe('made-up-1')
  })

  it('stores nothing when the download fails, so it is tried again', async () => {
    for (const files of [
      { 'idx/39_-99.json': 500 },
      { 'idx/39_-99.json': '<!doctype html>' },
      { 'idx/39_-99.json': [FIXTURE_ROW] }, // listed, but the map file is missing
    ]) {
      serve(files)
      await ensureCourseMap(course, NOW)
      expect(await getCourseMapRecord('abc')).toBeUndefined()
    }
  })

  it('refreshes after a month, keeping picks, and keeps the old map if that fails', async () => {
    serve(ONLINE)
    await ensureCourseMap(course, NOW)
    await saveGreenPick('abc', 3, 'g3')
    serve({})
    await ensureCourseMap(course, NOW + 31 * DAY)
    expect((await getCourseMapRecord('abc'))?.file).toBeDefined()
    serve({ ...ONLINE, 'maps/made-up-1.json': { ...FIXTURE_MAP, name: 'Renamed' } })
    await ensureCourseMap(course, NOW + 31 * DAY)
    expect(await getCourseMapRecord('abc')).toMatchObject({ file: { name: 'Renamed' }, picks: { 3: 'g3' } })
  })

  it('drops a map that has since been withheld, still listed or not, but keeps the picks', async () => {
    const withheld = { ...FIXTURE_MAP, held: 'outlines do not fit the survey' }
    for (const index of [[FIXTURE_ROW], []]) {
      await db.courseMaps.clear()
      serve(ONLINE)
      await ensureCourseMap(course, NOW)
      await saveGreenPick('abc', 3, 'g3')
      serve({ 'idx/39_-99.json': index, 'maps/made-up-1.json': withheld })
      await ensureCourseMap(course, NOW + 31 * DAY)
      const record = await getCourseMapRecord('abc')
      expect(record?.file).toBeUndefined()
      expect(record?.picks).toEqual({ 3: 'g3' })
    }
  })

  it('keeps the map and picks through anything but a withdrawal', async () => {
    const twin = ['twin', FIXTURE_ROW[1], -98.5, 39.502, 3]
    const file = { 'maps/made-up-1.json': FIXTURE_MAP }
    for (const files of [
      file, // no index tile
      { ...file, 'idx/39_-99.json': [] }, // no longer listed
      { ...file, 'idx/39_-99.json': [FIXTURE_ROW, twin] }, // now ambiguous
      { ...ONLINE, 'maps/made-up-1.json': { ...FIXTURE_MAP, v: 2 } }, // newer format
      { ...ONLINE, 'maps/made-up-1.json': { ...FIXTURE_MAP, w: {} } }, // broken
      { 'idx/39_-99.json': [['twin', FIXTURE_ROW[1], -98.5, 39.5, 3]], 'maps/twin.json': { v: 1, id: 'twin', held: 'x' } },
    ]) {
      await db.courseMaps.clear()
      serve(ONLINE)
      await ensureCourseMap(course, NOW)
      await saveGreenPick('abc', 3, 'g3')
      serve(files)
      await ensureCourseMap(course, NOW + 31 * DAY)
      expect(await getCourseMapRecord('abc')).toMatchObject({ file: { id: 'made-up-1' }, picks: { 3: 'g3' } })
    }
  })

  it('skips courses without coordinates', async () => {
    const fetched = serve(ONLINE)
    await ensureCourseMap({ ...course, location: { ...course.location, latitude: 0, longitude: 0 } }, NOW)
    expect(fetched).not.toHaveBeenCalled()
  })
})

it('keeps choices made for one round apart, for the last few rounds', async () => {
  await db.courseMaps.put({ id: 'abc', checkedAt: 'x', picks: { 1: 'g1', 2: 'g2' } })
  for (const r of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) await saveGreenPick('abc', 1, `${r}-green`, r)
  await saveGreenPick('abc', 3, 'g3', 'r6')
  const record = (await getCourseMapRecord('abc'))!
  expect(picksFor(record, 'r6')).toEqual({ 1: 'r6-green', 2: 'g2', 3: 'g3' })
  expect(picksFor(record, 'r1')).toEqual({ 1: 'g1', 2: 'g2' })
  expect(picksFor(record)).toEqual({ 1: 'g1', 2: 'g2' })
  expect(Object.keys(record.roundPicks!)).toHaveLength(5)
})

it('adds the map table to an existing v4 database without losing anything', async () => {
  db.close()
  await Dexie.delete('golftrax')
  const old = new Dexie('golftrax')
  old.version(4).stores({
    courses: 'id, lastPlayedDate',
    rounds: 'id, status, date, courseId, dirty, deletedAt',
    profile: 'id',
    syncState: 'id',
    shares: 'id, createdAt',
  })
  const rows = {
    courses: { id: 'abc', cachedAt: 'x' },
    rounds: { id: 'r1', status: 'draft', dirty: 1, holes: [{ holeNumber: 1, score: 5 }] },
    profile: { id: 'profile', name: 'P' },
    syncState: { id: 'sync', lastPulledTs: 7, userId: null },
    shares: { id: 'r1', shareId: 's' },
  }
  for (const [table, row] of Object.entries(rows)) await old.table(table).add(row)
  old.close()

  const upgraded = new GolfTraxDB()
  for (const [table, row] of Object.entries(rows)) {
    expect(await upgraded.table(table).toArray()).toEqual([row])
  }
  expect(await upgraded.courseMaps.count()).toBe(0)
  upgraded.close()
})
