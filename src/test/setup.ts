/**
 * The sync engine serves only the account the device says is signed in. The tests
 * in `syncClient.test.ts` predate that and only ever name one, so sign it in here:
 * their usual user before each test, and whoever they point the engine at.
 */
import { beforeEach, expect, vi } from 'vitest'

vi.mock('@/sync/syncState', async (original) => {
  const real = await original<typeof import('@/sync/syncState')>()
  return {
    ...real,
    setSyncUser: async (userId: string | null) => {
      await real.setSyncUser(userId)
      if (userId) await (await import('./account')).signInAs(userId)
    },
  }
})

beforeEach(async () => {
  if (!expect.getState().testPath?.endsWith('/sync/syncClient.test.ts')) return
  await (await import('./account')).signInAs('auth0|matt')
})
