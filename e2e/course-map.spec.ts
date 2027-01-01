import { test, expect, type Page } from '@playwright/test'
import { SAMPLE_HOLLOW, serveCourseMaps } from './fixtures/courseMaps'
import { stubCourseDetail, stubSearch } from './fixtures/courses'

async function openSetup(page: Page) {
  await stubSearch(page, { courses: [SAMPLE_HOLLOW] })
  await stubCourseDetail(page, SAMPLE_HOLLOW)
  await page.goto('/new')
  await page.getByRole('searchbox', { name: 'Search courses' }).fill('sample')
  await page.getByRole('button', { name: /Sample Hollow/ }).click()
  await expect(page.getByText('Select tee box')).toBeVisible()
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

  test('shows nothing when the build has no maps', async ({ page }) => {
    await openSetup(page)
    await expect(page.getByText(/Course map/)).toHaveCount(0)
    await startRound(page)
    await expect(page.getByText('Putts')).toBeVisible()
    await expect(page.getByRole('region', { name: 'Hole map' })).toHaveCount(0)
  })
})
