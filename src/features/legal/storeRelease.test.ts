import { describe, expect, it } from 'vitest'
import { missingFacts, PUBLISHER } from './publisher'

/**
 * The store release gate. Skipped in ordinary test runs, so missing facts never
 * hold up the website; `node store/check.mjs` turns it on.
 */
describe.skipIf(!process.env.GOLFTRAX_STORE_RELEASE)('store release', () => {
  it('has the publisher facts filled in (src/features/legal/publisher.ts)', () => {
    expect(missingFacts(PUBLISHER)).toEqual([])
  })
})
