import { test, expect, type Page } from '@playwright/test'
import { SAMPLE_HOLLOW, serveCourseMaps } from './fixtures/courseMaps'
import { FIXTURE_MAP, UNNUMBERED_MAP, UNNUMBERED_YARDS } from '../src/test/courseMapFixture'
import { stubCourseDetail, stubSearch } from './fixtures/courses'

async function openSetup(page: Page, course = SAMPLE_HOLLOW) {
  await stubSearch(page, { courses: [course] })
  await stubCourseDetail(page, course)
  await page.goto('/new')
  await page.getByRole('searchbox', { name: 'Search courses' }).fill('sample')
  await page.getByRole('button', { name: /Sample Hollow/ }).click()
  await expect(page.getByText('Select tee box')).toBeVisible()
}

/** The app starts following by itself where location is already allowed; here the tap must do it. */
async function askForLocation(page: Page) {
  await page.addInitScript(() => {
    navigator.permissions.query = async () => ({ state: 'prompt' }) as PermissionStatus
  })
}

async function startRound(page: Page) {
  await page.getByText('White').click()
  await page.getByRole('button', { name: 'Front 9' }).click()
  await page.getByRole('button', { name: 'Start round' }).click()
  await expect(page).toHaveURL(/\/round\//)
}

test.describe('Course maps', () => {
  test('plan from the course map, then play a round with it offline', async ({ page, context }) => {
    await serveCourseMaps(page)
    await openSetup(page)

    await page.getByRole('link', { name: /Course map and green slopes/ }).click()
    await expect(page.getByText('For planning and practice.')).toBeVisible()
    await expect(page.getByText('© OpenStreetMap contributors (ODbL)')).toBeVisible()
    await expect(page.getByText(/Heights: USGS 3DEP/)).toBeVisible()

    // Tap the middle of the map's second green by way of its button, then its slopes.
    await page.getByRole('button', { name: 'Hole 2' }).click()
    const big = page.getByRole('img', { name: 'Slopes on Hole 2' })
    await big.click()
    await expect(page.getByText('Slope there: 3.0%')).toBeVisible()
    await expect(page.getByRole('row', { name: /^1 / })).toContainText('153')

    await page.getByRole('button', { name: 'Back' }).click()
    await startRound(page)

    // Everything from here on comes from the phone.
    await context.setOffline(true)
    const panel = page.getByRole('region', { name: 'Hole map' })
    await expect(panel).toContainText('From the tee.')
    await expect(panel.getByRole('button', { name: /Front/ })).toHaveText(/366.*383.*399/)

    // The green is drawn at 1:480 (96 px to the inch), not fitted to the screen.
    await panel.getByRole('button', { name: /Front/ }).click()
    const green = panel.getByRole('img', { name: 'Slopes on green 1' })
    const box = await green.boundingBox()
    expect(box!.height).toBeCloseTo((30 + 3) * 7.874, 0) // 30 m deep plus margins, seen from the west
    await expect(panel).not.toContainText(/climb|plays like/i)

    // Scoring carries on underneath.
    await page.getByRole('button', { name: '4', exact: true }).first().click()
    await expect(page.getByText('E · thru 1')).toBeVisible()

    // Hole 3 is not on the map: the player points to its green once, and it sticks.
    await page.getByRole('button', { name: 'Next' }).click()
    await page.getByRole('button', { name: 'Next' }).click()
    await expect(panel).toContainText('show which green is hole 3')
    await panel.getByText('Pick from a list').click()
    await panel.getByRole('button', { name: 'Green C' }).click()
    await expect(panel.getByRole('img', { name: 'Slopes on green 3' })).toBeVisible()
    await expect(panel).toContainText('Yardages need your location.')
  })

  test('measures from the player once they share their location', async ({ page, context }) => {
    await askForLocation(page)
    await serveCourseMaps(page)
    await openSetup(page)
    await expect(page.getByRole('link', { name: /Course map and green slopes/ })).toBeVisible()
    await startRound(page)
    const panel = page.getByRole('region', { name: 'Hole map' })
    await expect(panel).toContainText('From the tee.')

    // 100 m due west of the first green's centre (map point -150, 50).
    await context.grantPermissions(['geolocation'])
    await context.setGeolocation({ latitude: 39.5009372, longitude: -98.5017567, accuracy: 4 })
    await panel.getByRole('button', { name: 'Use my location' }).click()
    await expect(panel).toContainText('From where you are, give or take 4 yd')
    await expect(panel.getByRole('button', { name: /Front/ })).toHaveText(/93.*109.*126/)
  })

  test('numbers an unnumbered map from the scorecard, and says so', async ({ page }) => {
    await serveCourseMaps(page, UNNUMBERED_MAP, [UNNUMBERED_MAP.id, UNNUMBERED_MAP.name, -98.5, 39.5, 9])
    const white = SAMPLE_HOLLOW.tees.male[0]
    const holes = UNNUMBERED_YARDS.map((y, i) => ({ par: y < 250 ? 3 : y < 470 ? 4 : 5, yardage: y + 3, handicap: i + 1 }))
    await openSetup(page, { ...SAMPLE_HOLLOW, tees: { male: [{ ...white, holes }], female: [] } })

    await page.getByRole('link', { name: /Course map and green slopes/ }).click()
    await expect(page.getByRole('button', { name: 'Hole 7*' })).toBeVisible()
    await expect(page.getByText(/We worked out this number/)).toBeVisible()
    await page.getByRole('button', { name: 'Hole 7*' }).click()
    await expect(page.getByRole('heading', { name: /Hole 7\*/ })).toBeFocused()
    await page.getByRole('button', { name: 'Back' }).click()

    await startRound(page)
    const panel = page.getByRole('region', { name: 'Hole map' })
    await expect(panel).toContainText('We worked out this hole’s number')
    await expect(panel.getByRole('button', { name: /Front/ })).toHaveText(/380/)

    // The player's own choice wins, and the note goes.
    await panel.getByRole('button', { name: /Front/ }).click()
    await panel.getByRole('button', { name: 'Wrong green? Change it' }).click()
    await panel.getByText('Pick from a list').click()
    await panel.getByRole('button', { name: 'Hole 4*' }).click()
    await expect(panel.getByRole('img', { name: 'Slopes on green 1' })).toBeVisible()
    await expect(panel).not.toContainText('We worked out')
  })

  test('falls back to the tee while the fix is poor', async ({ page, context }) => {
    await askForLocation(page)
    await serveCourseMaps(page)
    await openSetup(page)
    await expect(page.getByRole('link', { name: /Course map and green slopes/ })).toBeVisible()
    await startRound(page)
    const panel = page.getByRole('region', { name: 'Hole map' })
    await expect(panel).toContainText('From the tee.')
    await context.grantPermissions(['geolocation'])
    await context.setGeolocation({ latitude: 39.5009372, longitude: -98.5017567, accuracy: 80 })
    await panel.getByRole('button', { name: 'Use my location' }).click()
    await expect(panel).toContainText('From the tee. Finding a better fix…')
    await context.setGeolocation({ latitude: 39.5009372, longitude: -98.5017567, accuracy: 8 })
    await expect(panel).toContainText('From where you are, give or take 9 yd')
  })

  test('a broken map never gets in the way of a round', async ({ page }) => {
    await serveCourseMaps(page, { ...FIXTURE_MAP, w: {} } as unknown as typeof FIXTURE_MAP)
    await openSetup(page)
    await startRound(page)
    await expect(page.getByText('Putts')).toBeVisible()
    await expect(page.getByRole('region', { name: 'Hole map' })).toHaveCount(0)
  })

  test('shows nothing when the build has no maps', async ({ page }) => {
    await openSetup(page)
    await expect(page.getByText(/Course map/)).toHaveCount(0)
    await startRound(page)
    await expect(page.getByText('Putts')).toBeVisible()
    await expect(page.getByRole('region', { name: 'Hole map' })).toHaveCount(0)
  })
})
