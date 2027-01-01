import type { Page } from '@playwright/test'
import type { ApiCourse, ApiHole } from '../../src/api/types'
import type { IndexRow, RawCourseMap } from '../../src/domain/courseMap'
import { FIXTURE_MAP, FIXTURE_ROW } from '../../src/test/courseMapFixture'
import { PEBBLE_BEACH_DETAIL } from './courses'

const hole = (par: number, yardage: number, handicap: number): ApiHole => ({ par, yardage, handicap })

/** The made-up course, as GolfCourseAPI would describe it. */
export const SAMPLE_HOLLOW: ApiCourse = {
  id: '900',
  club_name: 'Sample Hollow Golf Course',
  course_name: 'Sample Hollow',
  location: {
    address: '', city: 'Nowhere', state: 'KS', country: 'United States',
    latitude: 39.5002, longitude: -98.5003,
  },
  tees: {
    male: [
      {
        ...PEBBLE_BEACH_DETAIL.tees.male[0],
        tee_name: 'White',
        number_of_holes: 9,
        holes: [hole(4, 383, 1), hole(3, 153, 2), ...Array.from({ length: 7 }, (_, i) => hole(4, 360, i + 3))],
      },
    ],
    female: [],
  },
}

const BASE = '/e2e-course-maps'

/**
 * Switch course maps on for one test and serve them. The feature is fixed at build
 * time by VITE_COURSE_MAPS_URL, which is unset for the suite (so every other spec
 * covers the inert build); here the dev server's config module is patched instead.
 * Returns the paths requested.
 */
export async function serveCourseMaps(
  page: Page,
  map: RawCourseMap = FIXTURE_MAP,
  row: IndexRow = FIXTURE_ROW,
): Promise<string[]> {
  const asked: string[] = []
  await page.route(/\/src\/course-maps\/config\.ts/, async (route) => {
    const response = await route.fetch()
    const body = (await response.text()).replaceAll(
      'import.meta.env.VITE_COURSE_MAPS_URL',
      JSON.stringify(BASE),
    )
    await route.fulfill({ response, body })
  })
  await page.route(`**${BASE}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname.slice(BASE.length + 1)
    asked.push(path)
    const tile = `idx/${Math.floor(row[3])}_${Math.floor(row[2])}.json`
    if (path === tile) await route.fulfill({ json: [row] })
    else if (path === `maps/${map.id}.json`) await route.fulfill({ json: map })
    else await route.fulfill({ status: 404, body: '' })
  })
  return asked
}
