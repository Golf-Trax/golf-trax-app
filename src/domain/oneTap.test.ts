import { describe, expect, it } from 'vitest'
import { possible, tapRows } from './oneTap'

describe('one-tap grid', () => {
  it('says exactly what each cell records', () => {
    const rows = tapRows(4, 'usual', 'usual')
    expect(rows.map((r) => `${r.score} ${r.name}`)).toEqual([
      '3 Birdie', '4 Par', '5 Bogey', '6 Double', '7 Triple', '8 +4', '9 +5',
    ])
    expect(rows[2].cells.map((c) => c.label)).toEqual([
      '5, 1 putt, fairway hit', '5, 2 putts, fairway hit', '5, 3 putts, fairway hit',
      '5, 1 putt, fairway missed', '5, 2 putts, fairway missed', '5, 3 putts, fairway missed',
    ])
  })

  it('has no fairway on a par 3', () => {
    expect(tapRows(3, 'usual', 'usual')[0].cells.map((c) => c.label)).toEqual([
      '2, 1 putt', '2, 2 putts', '2, 3 putts',
    ])
  })

  it('reaches every score from an ace to par+11 exactly once', () => {
    for (const par of [3, 4, 5, 6]) {
      const all = (['lower', 'usual', 'higher'] as const).flatMap((w) =>
        tapRows(par, w, 'usual').map((r) => r.score),
      )
      expect(all).toEqual(Array.from({ length: par + 11 }, (_, i) => i + 1))
    }
  })

  it('rules out more putts than strokes', () => {
    expect(possible(2, 2)).toBe(false)
    expect(possible(2, 1)).toBe(true)
    expect(possible(1, 0)).toBe(true)
  })
})
