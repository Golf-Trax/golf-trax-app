// fake-indexeddb must be installed before the Dexie singleton is imported.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import type { Round } from '@/db/types'
import { getStorageProtection, protectStoredRounds, requestStorageProtection } from './persistentStorage'

const storage = (persisted: boolean, persist = vi.fn(async () => true)) => {
  vi.stubGlobal('navigator', { storage: { persisted: async () => persisted, persist } })
  return persist
}

beforeEach(async () => {
  await db.rounds.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('requestStorageProtection', () => {
  it('asks once when not yet persisted', async () => {
    const persist = storage(false)
    expect(await requestStorageProtection()).toBe('protected')
    expect(persist).toHaveBeenCalledOnce()
  })

  it('does not ask again when already granted', async () => {
    const persist = storage(true)
    expect(await requestStorageProtection()).toBe('protected')
    expect(persist).not.toHaveBeenCalled()
  })

  it('reports refusal, errors and absence without throwing', async () => {
    storage(
      false,
      vi.fn(async () => false),
    )
    expect(await requestStorageProtection()).toBe('unprotected')
    storage(
      false,
      vi.fn(async () => {
        throw new Error('nope')
      }),
    )
    expect(await requestStorageProtection()).toBe('unprotected')
    vi.stubGlobal('navigator', {})
    expect(await requestStorageProtection()).toBe('unsupported')
    expect(await getStorageProtection()).toBe('unsupported')
  })
})

describe('protectStoredRounds', () => {
  it('waits until there is a round to protect', async () => {
    const persist = storage(false)
    protectStoredRounds()
    await new Promise((r) => setTimeout(r, 50))
    expect(persist).not.toHaveBeenCalled()
    await db.rounds.add({ id: 'r1' } as Round)
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce())
  })
})
