import { test, expect } from '@playwright/test'
import { seedRound } from './fixtures/rounds'

test('importing an older backup keeps the newer round and says so', async ({ page }) => {
  await seedRound(page, { id: 'e2e-restore-0001', status: 'complete' })
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: 'Storage' })).toBeVisible()

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export backup' }).click()
  const stream = await (await download).createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk as Buffer)
  const backup = JSON.parse(Buffer.concat(chunks).toString())
  backup.data.rounds[0].updatedAt = '2020-01-01T00:00:00.000Z'

  await page.locator('input[type=file]').setInputFiles({
    name: 'old.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup)),
  })
  await page.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(page.getByText('Kept 1 newer or saved round already on this device.')).toBeVisible()
})
