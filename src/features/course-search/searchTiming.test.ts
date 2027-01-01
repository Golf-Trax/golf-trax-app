import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { scheduleSearch } from './searchTiming'

/** Each search that fires is one call from a small daily supplier allowance. */
describe('searches spent by one golfer typing', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  /** Type `text` with the given gap before each key, as the search box does. */
  function typeQuery(text: string, gaps: (i: number) => number): string[] {
    const sent: string[] = []
    let cancel = () => {}
    for (let i = 1; i <= text.length; i++) {
      vi.advanceTimersByTime(gaps(i - 1))
      cancel()
      const query = text.slice(0, i)
      cancel = scheduleSearch(query, () => sent.push(query.trim())) ?? (() => {})
    }
    vi.advanceTimersByTime(5000)
    return sent
  }

  it('sends one search for unhurried one-thumb typing', () => {
    expect(typeQuery('pebble beach', () => 500)).toEqual(['pebble beach'])
  })

  it('does not search a two-letter start, even after a long pause', () => {
    expect(typeQuery('pe', () => 100)).toEqual([])
    expect(typeQuery('pin', (i) => (i === 2 ? 3000 : 100))).toEqual(['pin'])
  })
})
