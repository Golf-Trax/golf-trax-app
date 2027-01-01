import { test, expect, type Page } from '@playwright/test'

/** One-tap entry: what it records, what it costs in taps, and that it is saved. */

const PARS = [4, 5, 3, 4, 4, 3, 5, 4, 4, 4, 3, 5, 4, 4, 4, 3, 4, 5]

async function seedDraft(page: Page, id: string) {
  await page.goto('/')
  await page.waitForFunction(async () =>
    (await indexedDB.databases()).some((d) => d.name === 'golftrax'),
  )
  await page.evaluate(
    ({ id, pars }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('golftrax')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const tx = open.result.transaction('rounds', 'readwrite')
          const now = new Date().toISOString()
          tx.objectStore('rounds').put({
            id, courseId: 'c', courseName: 'Test', clubName: 'Test', gender: 'male', teeName: 'White',
            roundLength: '18', status: 'draft', date: now, updatedAt: now, dirty: 0, owner: 'local',
            holes: pars.map((par, i) => ({ holeNumber: i + 1, par, handicap: i + 1, yardage: 350 })),
          })
          tx.oncomplete = () => (open.result.close(), resolve())
          tx.onerror = () => reject(tx.error)
        }
      }),
    { id, pars: PARS },
  )
}

async function stored(page: Page, id: string) {
  return page.evaluate(
    (id) =>
      new Promise<{ status: string; totalScore: number; holes: Record<string, unknown>[] }>((resolve) => {
        const open = indexedDB.open('golftrax')
        open.onsuccess = () => {
          const get = open.result.transaction('rounds').objectStore('rounds').get(id)
          get.onsuccess = () => (open.result.close(), resolve(get.result))
        }
      }),
    id,
  )
}

test('a full round with putts and fairways takes 20 taps and every one is stored', async ({ page }) => {
  await seedDraft(page, 'r18')
  await page.goto('/round/r18')
  await page.getByRole('button', { name: 'One-tap' }).click() // a setting, kept for good

  const entered = PARS.map((par, i) => ({
    score: par + (i % 4),
    putts: 1 + (i % 2),
    fairwayHit: par === 3 ? undefined : i % 3 === 0,
  }))
  let taps = 0
  for (const e of entered) {
    const fairway = e.fairwayHit === undefined ? '' : e.fairwayHit ? ', fairway hit' : ', fairway missed'
    const name = `${e.score}, ${e.putts} ${e.putts === 1 ? 'putt' : 'putts'}${fairway}`
    await page.getByRole('button', { name, exact: true }).click()
    taps++
  }
  await page.getByRole('button', { name: 'Review & Finish' }).click()
  await page.getByRole('button', { name: 'Save round' }).click()
  taps += 2
  await expect(page.getByText('Round saved')).toBeVisible()
  expect(taps).toBe(20)

  const round = await stored(page, 'r18')
  expect(round.status).toBe('complete')
  expect(round.holes.map(({ score, putts, fairwayHit }) => ({ score, putts, fairwayHit }))).toEqual(entered)
})

test('undo puts back what was there, and unusual scores are two taps', async ({ page }) => {
  await seedDraft(page, 'r1')
  await page.goto('/round/r1')
  await page.getByRole('button', { name: 'One-tap' }).click()

  await page.getByRole('button', { name: '5, 2 putts, fairway hit', exact: true }).click()
  await expect(page.getByText('Hole 2 · 2 of 18')).toBeVisible()
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(page.getByText('Hole 1 · 1 of 18')).toBeVisible()
  await expect.poll(async () => (await stored(page, 'r1')).holes[0].score).toBeUndefined()

  await page.getByRole('button', { name: 'Higher score' }).click()
  await page.getByRole('button', { name: '10, 3 putts, fairway missed', exact: true }).click()
  await page.getByRole('button', { name: '0 or 4+ putts' }).click()
  await page.getByRole('button', { name: '5, 0 putts, fairway hit', exact: true }).click()
  await expect
    .poll(async () => (await stored(page, 'r1')).holes.slice(0, 2).map((h) => [h.score, h.putts]))
    .toEqual([[10, 3], [5, 0]])
})

test('on a small phone every row, switch and Undo is on screen, up to par+5', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await seedDraft(page, 'r1')
  await page.goto('/round/r1')
  await page.getByRole('button', { name: 'One-tap' }).click()
  await page.getByRole('button', { name: '9, 2 putts, fairway missed', exact: true }).click()
  // Hole 2 is a par 5, so par+5 is a 10.
  const bar = (await page.getByRole('button', { name: 'Undo' }).boundingBox())!
  for (const name of ['10, 3 putts, fairway missed', 'Higher score', '0 or 4+ putts']) {
    const box = (await page.getByRole('button', { name, exact: true }).boundingBox())!
    expect(box.y + box.height, name).toBeLessThanOrEqual(bar.y)
  }
})

test('the website still opens on the keypad', async ({ page }) => {
  await seedDraft(page, 'r1')
  await page.goto('/round/r1')
  await expect(page.getByRole('button', { name: 'Par 4' })).toBeVisible()
})
