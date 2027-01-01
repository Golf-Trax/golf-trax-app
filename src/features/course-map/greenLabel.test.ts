import { expect, it } from 'vitest'
import { parseCourseMap } from '@/domain/courseMap'
import { FIXTURE_MAP } from '@/test/courseMapFixture'
import { greenLabel, greenLetter, showsWorked } from './greenLabel'

const labels = (loops: (string | undefined)[]) => {
  const holes = FIXTURE_MAP.holes!.map((h, i) => ({ ...h, loop: loops[i] }))
  const map = parseCourseMap({ ...FIXTURE_MAP, holes })
  return map.greens.map((g) => greenLabel(map, g))
}

it('names greens by hole, adding the loop only when there are several', () => {
  expect(labels([undefined, undefined])).toEqual(['Hole 1', 'Hole 2', 'Green C'])
  expect(labels(['Main', 'Main'])).toEqual(['Hole 1', 'Hole 2', 'Green C'])
  expect(labels(['Red', 'Blue'])).toEqual(['Hole 1 · Red', 'Hole 2 · Blue', 'Green C'])
})

it('letters past Z', () => {
  const g = parseCourseMap(FIXTURE_MAP).greens[0]
  expect([0, 25, 26, 35].map((index) => greenLetter({ ...g, index }))).toEqual(['A', 'Z', 'AA', 'AJ'])
})

it('marks worked-out numbers, and leaves them off greens that have a drawn one', () => {
  const map = parseCourseMap(FIXTURE_MAP)
  expect(showsWorked(map)).toBe(false)
  map.holes.push({ ...map.holes[0], number: 3, green: 2, worked: true }, { ...map.holes[0], number: 10, worked: true })
  expect(map.greens.map((g) => greenLabel(map, g))).toEqual(['Hole 1', 'Hole 2', 'Hole 3*'])
  expect(showsWorked(map)).toBe(true)
})
