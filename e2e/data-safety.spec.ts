import { test, expect, type Page } from '@playwright/test'
import { seedRound } from './fixtures/rounds'

/**
 * No golfer ever loses a round, score, putt, fairway or note. Each test drives
 * the real UI through a way data used to go missing.
 */

const ID = 'e2e-safety-0001'
const SUMMARY = `/round/${ID}/summary`

const notes = (page: Page) => page.getByRole('textbox', { name: 'Notes' })
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

/** The stored row, read straight from IndexedDB. */
function storedRound(page: Page) {
  return page.evaluate(
    (id) =>
      new Promise<{
        status: string
        notes?: string
        holes: { score?: number; putts?: number }[]
      }>((resolve) => {
        const open = indexedDB.open('golftrax')
        open.onsuccess = () => {
          const get = open.result.transaction('rounds').objectStore('rounds').get(id)
          get.onsuccess = () => {
            open.result.close()
            resolve(get.result)
          }
        }
      }),
    ID,
  )
}

/** Open the summary from the entry screen, as a golfer does (SPA navigation). */
async function openFromEntry(page: Page) {
  await seedRound(page, { id: ID, status: 'draft' })
  await page.goto(`/round/${ID}`)
  await button(page, 'Finish').click()
  await expect(button(page, 'Save round')).toBeVisible()
}

test('a saved round stays saved after going back and tapping', async ({ page }) => {
  await openFromEntry(page)
  await button(page, 'Save round').click()
  await expect(page.getByText('Round saved')).toBeVisible()
  await page.goBack()
  await button(page, '7').click()

  await expect.poll(async () => (await storedRound(page)).holes[0].score).toBe(7)
  expect((await storedRound(page)).status).toBe('complete')
  await button(page, 'Finish').click()
  await button(page, 'Done').click()
  await expect(button(page, 'Pine Ridge Golf Club round')).toBeVisible()
})

test('notes survive going back to edit the scores', async ({ page }) => {
  await openFromEntry(page)
  await notes(page).fill('Windy, played with Sam')
  await notes(page).blur()
  await button(page, 'Back to editing').click()
  await button(page, '3').click()
  await button(page, 'Finish').click()

  await expect(notes(page)).toHaveValue('Windy, played with Sam')
  expect((await storedRound(page)).notes).toBe('Windy, played with Sam')
})

test('notes survive browser back straight after typing', async ({ page }) => {
  await openFromEntry(page)
  await notes(page).pressSequentially('Greens were fast')
  await page.goBack()
  await expect(button(page, 'Finish')).toBeVisible()

  await expect.poll(async () => (await storedRound(page)).notes).toBe('Greens were fast')
})

test('notes survive a refresh straight after typing', async ({ page }) => {
  await openFromEntry(page)
  await notes(page).pressSequentially('Greens were fast')
  await page.reload()

  await expect(notes(page)).toHaveValue('Greens were fast')
})

test('rapid taps survive an immediate refresh', async ({ page }) => {
  await seedRound(page, { id: ID, status: 'draft' })
  await page.goto(`/round/${ID}`)
  await button(page, '1').click()
  await button(page, '2').click()
  await button(page, '4').first().click()
  await page.reload()

  await expect(button(page, 'Finish')).toBeVisible()
  expect((await storedRound(page)).holes[0].score).toBe(4)
})

test('a summary edit shows on the entry screen and survives the next tap', async ({ page }) => {
  await openFromEntry(page)
  await button(page, 'Edit hole 1').click()
  await page.getByRole('dialog').getByRole('button', { name: '9', exact: true }).click()
  await button(page, 'Done').click()
  await button(page, 'Back to editing').click()

  await expect(page.getByLabel('Score 9')).toBeVisible()
  await button(page, '3 putts').click()
  await expect.poll(async () => (await storedRound(page)).holes[0]).toMatchObject({
    score: 9,
    putts: 3,
  })
})

test('two digits typed quickly in the summary editor both land', async ({ page }) => {
  await openFromEntry(page)
  await button(page, 'Edit hole 1').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '1', exact: true }).first().click()
  await dialog.getByRole('button', { name: '0', exact: true }).first().click()

  await expect(dialog.getByLabel('Score 10')).toBeVisible()
  await expect.poll(async () => (await storedRound(page)).holes[0].score).toBe(10)
})

test('a second tab never wipes notes or scores from the first', async ({ page, context }) => {
  await openFromEntry(page)
  const other = await context.newPage()
  await other.goto(SUMMARY)
  await expect(notes(other)).toHaveValue('')

  await notes(page).fill('From the first tab')
  await expect(notes(other)).toHaveValue('From the first tab')
  await notes(other).focus()
  await notes(other).blur()

  await button(page, 'Back to editing').click()
  await other.getByRole('button', { name: 'Edit hole 2', exact: true }).click()
  await other.getByRole('dialog').getByRole('button', { name: '8', exact: true }).click()
  await expect.poll(async () => (await storedRound(page)).holes[1].score).toBe(8)
  await button(page, '7').click()

  await expect.poll(async () => (await storedRound(page)).holes[0].score).toBe(7)
  const stored = await storedRound(page)
  expect(stored.holes[1].score).toBe(8)
  expect(stored.notes).toBe('From the first tab')
})

/** Hold a write lock from another tab, so writes cannot commit, as on a slow phone. */
const holdWrites = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const open = indexedDB.open('golftrax')
        open.onsuccess = () => {
          const tx = open.result.transaction('rounds', 'readwrite')
          tx.oncomplete = () => open.result.close()
          const w = window as unknown as { release?: boolean }
          const spin = () => {
            tx.objectStore('rounds').get('none').onsuccess = () => {
              resolve()
              if (!w.release) spin()
            }
          }
          spin()
        }
      }),
  )
const releaseWrites = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { release: boolean }
    w.release = true
  })

test('a score cleared just before closing stays cleared', async ({ page, context }) => {
  await seedRound(page, { id: ID, status: 'draft' })
  await page.goto(`/round/${ID}`)
  await expect(page.getByLabel('Score 5')).toBeVisible()
  const other = await context.newPage()
  await other.goto('/settings')

  await holdWrites(other)
  await button(page, 'Delete').click()
  await page.close({ runBeforeUnload: true })
  await releaseWrites(other)
  await other.goto(`/round/${ID}`)

  await expect.poll(async () => (await storedRound(other)).holes[0].score).toBeUndefined()
})

test('an edit lost by a closed tab never replaces a later one', async ({ page, context }) => {
  await seedRound(page, { id: ID, status: 'draft' })
  await page.goto(`/round/${ID}`)
  await expect(page.getByLabel('Score 5')).toBeVisible()
  const other = await context.newPage()
  await other.goto(`/round/${ID}`)
  await expect(other.getByLabel('Score 5')).toBeVisible()
  const helper = await context.newPage()
  await helper.goto('/settings')

  await holdWrites(helper)
  await button(page, '7').click()
  await page.close({ runBeforeUnload: true })
  await releaseWrites(helper)
  await button(other, '8').click()
  await expect.poll(async () => (await storedRound(other)).holes[0].score).toBe(8)
  await other.reload()

  await expect(other.getByLabel('Score 8')).toBeVisible()
  expect((await storedRound(other)).holes[0].score).toBe(8)
})

test('a round stays saved when the app closes before the save lands', async ({ page }) => {
  await openFromEntry(page)
  // Hold the rounds store busy so the save is still queued when the page goes.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const open = indexedDB.open('golftrax')
        open.onsuccess = () => {
          const store = open.result.transaction('rounds', 'readwrite').objectStore('rounds')
          const spin = () => (store.count().onsuccess = spin)
          spin()
          resolve()
        }
      }),
  )
  await button(page, 'Save round').click()
  await expect(page.getByText('Round saved')).toBeHidden()
  await page.reload()

  await expect.poll(async () => (await storedRound(page)).status).toBe('complete')
  await expect(button(page, 'Done')).toBeVisible()
})

test('a round the server refused says so in history and on the round', async ({ page }) => {
  await seedRound(page, { id: ID, status: 'complete', refused: true })
  await page.goto('/rounds')
  await expect(page.getByText('Not synced')).toBeVisible()
  await button(page, 'Pine Ridge Golf Club round').click()
  await expect(page.getByText('This round isn’t synced')).toBeVisible()
})

test('typing 0 then 7 on the numpad shows 7', async ({ page }) => {
  await seedRound(page, { id: ID, status: 'draft' })
  await page.goto(`/round/${ID}`)
  await button(page, '0').click()
  await button(page, '7').click()
  await expect(page.getByLabel('Score 7', { exact: true })).toHaveText('7')
})
