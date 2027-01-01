import { describe, expect, it } from 'vitest'
import { rulesPxPerMetre } from './rulesScale'

describe('rulesPxPerMetre', () => {
  /** Real inches that 5 yards of green take up on a screen. */
  const inches = (px: number, pxPerInch: number) => (px * 5 * 0.9144) / pxPerInch

  it('stays within 3/8 inch per 5 yards on real screens', () => {
    // [short side in CSS px, CSS px per real inch]
    for (const [side, ppi] of [[320, 163], [412, 158], [320, 116], [430, 153], [744, 163], [1080, 82]]) {
      expect(inches(rulesPxPerMetre(side), ppi)).toBeLessThanOrEqual(0.375)
    }
  })

  it('shrinks with pinch zoom so the green never looks bigger', () => {
    expect(rulesPxPerMetre(412, 2) * 2).toBeCloseTo(rulesPxPerMetre(412), 9)
    expect(rulesPxPerMetre(412, 0.5)).toBe(rulesPxPerMetre(412))
  })
})
