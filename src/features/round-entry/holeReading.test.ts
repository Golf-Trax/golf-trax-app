import { expect, it } from 'vitest'
import { findHole, parseCourseMap, toLatLon } from '@/domain/courseMap'
import { FIXTURE_MAP } from '@/test/courseMapFixture'
import { describeDoubt, describeSource, readHole } from './holeReading'

const map = parseCourseMap(FIXTURE_MAP)
const first = findHole(map, 1)!
const at = (x: number, y: number, accuracy = 5) => {
  const { lat, lon } = toLatLon(map, { x, y })
  return { lat, lng: lon, accuracy, at: 0 }
}

it('warns about a wrong green wherever the yards are measured from', () => {
  const card = { yardage: 150 }
  for (const position of [null, at(-150, 50), at(-50, 50), at(-150, 50, 60)]) {
    const r = readHole(map, first, card, position)
    expect(r.cardDoubt).toBe(true)
    expect(describeDoubt(r, 'map', 150, false)).toContain('The card says 150 yards')
  }
  expect(readHole(map, first, { yardage: 380 }, at(-150, 50)).cardDoubt).toBe(false)
  expect(readHole(map, first, { yardage: 0 }, null).cardDoubt).toBe(false)
})

it('measures from the player only with a good fix', () => {
  expect(readHole(map, first, { yardage: 380 }, at(-150, 50, 25)).from).toBe('player')
  const loose = at(-150, 50, 26)
  const r = readHole(map, first, { yardage: 380 }, loose)
  expect(r.from).toBe('tee')
  expect(describeSource(r, 'on', loose)).toBe('From the tee. Finding a better fix…')
  const away = at(5000, 50)
  expect(describeSource(readHole(map, first, { yardage: 380 }, away), 'on', away)).toContain('not on this hole')
  expect(readHole(map, first, { yardage: 380 }, at(-50, 50)).from).toBe('green')
})

it('says so when the card has no yardage', () => {
  const r = readHole(map, first, { yardage: 0 }, null)
  expect(r.yards!.middle).toBeCloseTo(383, 0)
  expect(describeSource(r, 'off', null)).toContain('longest tee')
})

it('says when a number is worked out, or clashes with the card', () => {
  const r = readHole(map, first, { yardage: 380 }, null)
  expect(describeDoubt(r, 'worked', 380, false)).toContain('We worked out')
  expect(describeDoubt(r, 'map', 380, true)).toContain('don’t fit your scorecard')
  expect(describeDoubt(r, 'map', 380, false)).toBeNull()
  expect(describeDoubt(r, 'player', 380, true)).toBeNull()
})
