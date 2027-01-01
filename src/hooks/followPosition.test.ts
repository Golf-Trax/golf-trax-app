import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fixTime, followPosition, type LivePosition } from './followPosition'

const START = Date.parse('2026-06-01T12:00:00Z')

function setup() {
  let onFix: PositionCallback = () => undefined
  let onError: PositionErrorCallback = () => undefined
  const geo = {
    watchPosition: vi.fn((ok: PositionCallback, bad?: PositionErrorCallback | null) => {
      onFix = ok
      if (bad) onError = bad
      return geo.watchPosition.mock.calls.length
    }),
    clearWatch: vi.fn(),
  }
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState })
  const seen: (LivePosition | null)[] = []
  const denied = vi.fn()
  const stop = followPosition(geo, page as unknown as Document, { onPosition: (p) => seen.push(p), onDenied: denied })
  return {
    geo, seen, denied, stop,
    fix: (timestamp = Date.now()) =>
      onFix({ coords: { latitude: 39, longitude: -98, accuracy: 5 }, timestamp } as GeolocationPosition),
    fail: (code: number) => onError({ code } as GeolocationPositionError),
    show: (state: DocumentVisibilityState) => {
      page.visibilityState = state
      page.dispatchEvent(new Event('visibilitychange'))
    },
  }
}

beforeEach(() => void vi.useFakeTimers({ now: START }))
afterEach(() => void vi.useRealTimers())

it('asks again while the phone is silent, and drops a fix once it is too old', () => {
  const t = setup()
  t.fix()
  expect(t.seen.at(-1)).toMatchObject({ lat: 39, accuracy: 5, at: START })
  vi.advanceTimersByTime(10_000)
  expect(t.geo.watchPosition).toHaveBeenCalledTimes(2)
  expect(t.seen.at(-1)).not.toBeNull()
  vi.advanceTimersByTime(15_000)
  expect(t.seen.at(-1)).toBeNull()
  t.fix()
  expect(t.seen.at(-1)).toMatchObject({ at: START + 25_000 })
})

it('ignores a fix that is already old when it arrives', () => {
  const t = setup()
  t.fix(START - 30_000)
  expect(t.seen).toEqual([])
})

it('stops while the page is hidden and forgets where the player was', () => {
  const t = setup()
  t.fix()
  t.show('hidden')
  expect(t.seen.at(-1)).toBeNull()
  expect(t.geo.clearWatch).toHaveBeenCalledWith(1)
  vi.advanceTimersByTime(60_000)
  expect(t.geo.watchPosition).toHaveBeenCalledTimes(1)
  t.show('visible')
  expect(t.geo.watchPosition).toHaveBeenCalledTimes(2)
  t.stop()
  t.show('visible')
  vi.advanceTimersByTime(60_000)
  expect(t.geo.watchPosition).toHaveBeenCalledTimes(2)
})

it('gives up when permission is refused, and waits on other errors', () => {
  const t = setup()
  t.fail(3)
  expect(t.denied).not.toHaveBeenCalled()
  t.fail(1)
  expect(t.denied).toHaveBeenCalledOnce()
  expect(t.geo.clearWatch).toHaveBeenCalled()
})

it('reads odd phone clocks as now', () => {
  expect(fixTime(START - 3000, START)).toBe(START - 3000)
  expect(fixTime(START + 5000, START)).toBe(START)
  expect(fixTime(START - 31 * 365 * 86_400_000, START)).toBe(START)
})
