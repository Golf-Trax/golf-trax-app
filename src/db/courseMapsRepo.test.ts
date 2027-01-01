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
import { ensureCourseMap, getCourseMapRecord, saveGreenPick } from './courseMapsRepo'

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

  it('drops a map that has since been withheld', async () => {
    serve(ONLINE)
    await ensureCourseMap(course, NOW)
    serve({ ...ONLINE, 'maps/made-up-1.json': { ...FIXTURE_MAP, held: 'outlines do not fit the survey' } })
    await ensureCourseMap(course, NOW + 31 * DAY)
    expect((await getCourseMapRecord('abc'))?.file).toBeUndefined()
  })

  it('skips courses without coordinates', async () => {
    const fetched = serve(ONLINE)
    await ensureCourseMap({ ...course, location: { ...course.location, latitude: 0, longitude: 0 } }, NOW)
    expect(fetched).not.toHaveBeenCalled()
  })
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
