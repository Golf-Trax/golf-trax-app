// fake-indexeddb must be installed before the Dexie singleton is imported.
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import type { Round } from '@/db/types'
import { signInAs } from '@/test/account'
import { completeSignOut } from './signOut'

/** Signing out when there was nothing to ask about must still lose nothing. */

const USER = 'email|1'
const account = { userId: USER, getToken: async () => null, endSession: async () => {} }
const held = (over: Partial<Round> = {}) =>
  ({
    id: 'r1',
    status: 'complete',
    holes: [],
    owner: USER,
    version: 1,
    dirty: 0,
    date: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    ...over,
  }) as Round

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
  await signInAs(USER)
})

describe('completeSignOut', () => {
  it('stays signed in if something was saved since the check', async () => {
    await db.rounds.add(held({ dirty: 1 }))
    const logout = vi.fn()
    expect(await completeSignOut(account, logout, { keepIfUnsaved: true })).toBe(false)
    expect(logout).not.toHaveBeenCalled()
    expect(await db.rounds.count()).toBe(1)
    // The golfer, asked, chooses to lose it.
    expect(await completeSignOut(account, logout)).toBe(true)
    expect(await db.rounds.count()).toBe(0)
  })

  it('signs out when everything is in the cloud', async () => {
    await db.rounds.add(held())
    const logout = vi.fn()
    expect(await completeSignOut(account, logout, { keepIfUnsaved: true })).toBe(true)
    expect(logout).toHaveBeenCalledOnce()
    expect(await db.rounds.count()).toBe(0)
  })

  it('rejects, still signed in with its rounds, if clearing fails', async () => {
    await db.rounds.add(held())
    const broken = vi.spyOn(db.rounds, 'bulkDelete').mockRejectedValueOnce(new Error('idb'))
    const logout = vi.fn()
    await expect(completeSignOut(account, logout)).rejects.toThrow('idb')
    broken.mockRestore()
    expect(logout).not.toHaveBeenCalled()
    expect(await db.rounds.count()).toBe(1)
    expect(await db.linkState.get('account')).toBeDefined()
  })
})
