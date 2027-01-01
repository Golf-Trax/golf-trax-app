import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetDeletion, isReturningToDelete, rememberDeletion } from './deletionReturn'

const NOW = 1_800_000_000_000
const SIGNED_IN = '?code=abc&state=xyz'

beforeEach(() => {
  const data = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('returning to the deletion page after sign-in', () => {
  it('happens when Auth0 comes back, whether sign-in worked or not', () => {
    rememberDeletion(NOW)
    expect(isReturningToDelete(SIGNED_IN, NOW + 60_000)).toBe(true)
    expect(isReturningToDelete('?error=access_denied&state=xyz', NOW + 60_000)).toBe(true)
  })

  it('does not hijack an ordinary visit or an ordinary sign-in', () => {
    expect(isReturningToDelete(SIGNED_IN, NOW)).toBe(false)
    rememberDeletion(NOW)
    expect(isReturningToDelete('', NOW)).toBe(false)
    expect(isReturningToDelete('?utm_source=share', NOW)).toBe(false)
  })

  it('expires, and can be forgotten', () => {
    rememberDeletion(NOW)
    expect(isReturningToDelete(SIGNED_IN, NOW + 2 * 3_600_000)).toBe(false)
    forgetDeletion()
    expect(isReturningToDelete(SIGNED_IN, NOW)).toBe(false)
  })

  it('survives blocked storage', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(() => rememberDeletion()).not.toThrow()
    expect(isReturningToDelete(SIGNED_IN)).toBe(false)
  })
})
