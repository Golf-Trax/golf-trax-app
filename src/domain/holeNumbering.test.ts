import { describe, expect, it } from 'vitest'
import type { ApiCourse, ApiTeeBox } from '@/api/types'
import { findHole, parseCourseMap, type CourseMap, type MapHole } from './courseMap'
import { cardHoles, numberHoles, withNumbers, type CardHole, type Numbering } from './holeNumbering'
import { FIXTURE_MAP } from '@/test/courseMapFixture'

// Made-up courses: holes run up and down side by side, each next tee 50 m from the last green.
const LENGTHS = [380, 165, 510, 400, 350, 190, 430, 540, 330, 410, 150, 370, 560, 205, 440, 320, 475, 395]
const M = 0.9144

interface Made {
  map: CourseMap
  card: CardHole[]
}

/** Greens are listed back to front, so nothing can be read off their order in the file. */
function course(lengths: number[], { x0 = 0, extras = 0 } = {}): Made {
  const holes: MapHole[] = []
  const centres: { x: number; y: number }[] = []
  let y = 0
  lengths.forEach((yards, i) => {
    const x = x0 + (i < 9 ? i * 90 : (17 - i) * 90)
    const lane = i < 9 ? 0 : 900
    const up = i % 2 === 0 ? 1 : -1
    const from = { x, y: lane + y }
    const end = { x, y: from.y + up * yards * M }
    const tees = [0, 25, 55].map((d) => ({ x, y: from.y + up * d * M }))
    const green = lengths.length - 1 - i
    holes.push({ number: null, green, tees, line: [from, end] })
    centres[green] = end
    y = end.y - lane
    if (i === 8) y = 0
  })
  for (let k = 0; k < extras; k++) centres.push({ x: x0 - 150 - 40 * k, y: 30 })
  const base = parseCourseMap(FIXTURE_MAP)
  const map: CourseMap = {
    ...base,
    scale: 1,
    greens: centres.map((centre, index) => ({
      ...base.greens[0],
      index,
      id: `g${index}`,
      centre,
      ring: [-10, 10].flatMap((dx) => [-10, 10].map((dy) => ({ x: centre.x + dx, y: centre.y + dy }))),
      practice: index >= lengths.length,
    })),
    holes: [...holes].reverse(),
    tees: [],
  }
  const card = lengths.map((v) => ({ par: v < 250 ? 3 : v < 470 ? 4 : 5, yards: [v + 3, v - 22, v - 58] }))
  return { map, card }
}

function run(map: CourseMap, card: CardHole[], picks = {}): Numbering {
  const steps = numberHoles(map, card, picks)
  for (;;) {
    const s = steps.next()
    if (s.done) return s.value
  }
}
const greensOf = (n: Numbering, count: number) =>
  Array.from({ length: count }, (_, i) => n.holes.get(i + 1)?.green ?? null)
const backwards = (n: number) => Array.from({ length: n }, (_, i) => n - 1 - i)

describe('numberHoles', () => {
  it('numbers 18 holes from the card, leaving practice greens out', () => {
    const { map, card } = course(LENGTHS, { extras: 2 })
    const n = run(map, card)
    expect(greensOf(n, 18)).toEqual(backwards(18))
    expect(n.clash).toEqual([])
    expect(findHole(withNumbers(map, n), 4)).toMatchObject({ green: { id: 'g14' }, by: 'worked' })
  })

  it('numbers a nine, also when its card lists it twice', () => {
    const { map, card } = course(LENGTHS.slice(0, 9))
    expect(greensOf(run(map, card), 9)).toEqual(backwards(9))
    const second = card.map((h) => ({ ...h, yards: h.yards.map((y) => y + 8) }))
    expect(greensOf(run(map, [...card, ...second]), 18)).toEqual([...backwards(9), ...backwards(9)])
  })

  it('says nothing when the card is another course’s, has no yardages, or most greens are missing', () => {
    const { map, card } = course(LENGTHS)
    const other = [...LENGTHS].map((v, i) => ({ par: 4, yards: [LENGTHS[(i * 7 + 5) % 18] + (v % 60)] }))
    expect(run(map, other).holes.size).toBe(0)
    expect(run(map, card.map((h) => ({ ...h, yards: [] }))).holes.size).toBe(0)
    const half = { ...map, holes: map.holes.slice(0, 11) }
    expect(run(half, card).holes.size).toBe(0)
  })

  it('leaves holes open that the card can’t tell apart', () => {
    const { map, card } = course(Array(18).fill(370))
    expect(run(map, card).holes.size).toBeLessThan(18)
    const n = run(map, card)
    for (const [hole, h] of n.holes) expect(h.green).toBe(18 - hole)
  })

  it('takes the player’s word over its own', () => {
    const { map, card } = course(LENGTHS)
    const picks = { 4: 'g3' }
    const n = run(map, card, picks)
    expect(n.holes.has(4)).toBe(false)
    expect([...n.holes.values()].some((h) => h.green === 3)).toBe(false)
    expect(findHole(withNumbers(map, n), 4, picks)).toMatchObject({ green: { id: 'g3' }, by: 'player' })
  })

  it('never renumbers drawn holes, and fills in the ones left out', () => {
    const { map, card } = course(LENGTHS)
    const drawn = {
      ...map,
      holes: map.holes.map((h) => (h.green === 10 ? h : { ...h, number: 18 - h.green })),
    }
    const n = run(drawn, card)
    expect([...n.holes.keys()]).toEqual([8])
    expect(n.holes.get(8)!.green).toBe(10)
    expect(n.clash).toEqual([])
  })

  it('flags drawn numbers that clash with the card, and leaves them standing', () => {
    const { map, card } = course(LENGTHS)
    const turned = {
      ...map,
      holes: map.holes.map((h) => ({ ...h, number: ((18 - h.green + 8) % 18) + 1 })),
    }
    const n = run(turned, card)
    expect(n.clash.length).toBeGreaterThan(9)
    expect(n.holes.size).toBe(0)
    expect(findHole(withNumbers(turned, n), 1)).toMatchObject({ by: 'map' })
  })

  it('finds which of three nines a card plays', () => {
    const a = course(LENGTHS.slice(0, 9))
    const b = course(LENGTHS.slice(9), { x0: 1500 })
    const c = course([420, 340, 180, 530, 300, 390, 155, 450, 500], { x0: 3000 })
    const greens = [a, b, c].flatMap(({ map }, k) => map.greens.map((g) => ({ ...g, index: g.index + 9 * k, id: `${'abc'[k]}${g.index}` })))
    const holes = [a, b, c].flatMap(({ map }, k) =>
      map.holes.map((h) => ({ ...h, green: h.green + 9 * k, number: 9 - h.green, loop: 'ABC'[k] })),
    )
    const map: CourseMap = { ...a.map, greens, holes }
    expect(findHole(map, 1)).toBeNull()
    const n = run(map, [...a.card, ...c.card])
    const found = withNumbers(map, n)
    expect(findHole(found, 1)!.green.id).toBe('a8')
    expect(findHole(found, 10)!.green.id).toBe('c8')
    expect(findHole(found, 18)!.green.id).toBe('c0')
  })

  it('drops numbers guessed from the layout alone when the card won’t back them', () => {
    const { map } = course(LENGTHS)
    const guessed = { ...map, holes: map.holes.map((h) => ({ ...h, number: h.green + 1, worked: true })) }
    expect(findHole(withNumbers(guessed, { holes: new Map(), clash: [] }), 1)).toBeNull()
  })
})

describe('cardHoles', () => {
  const box = (yards: number[]) =>
    ({ tee_name: 'T', holes: yards.map((yardage, i) => ({ par: 4, yardage, handicap: i + 1 })) }) as ApiTeeBox
  const of = (male: ApiTeeBox[], female: ApiTeeBox[] = []) => cardHoles({ tees: { male, female } } as ApiCourse)

  it('gathers every tee set, longest first, without blanks or repeats', () => {
    const nine = (y: number) => Array(9).fill(y)
    expect(of([box(nine(300)), box(nine(350)), box(nine(0))], [box(nine(300))])![0]).toEqual({ par: 4, yards: [350, 300] })
  })

  it('goes by the fullest sets, and refuses odd cards', () => {
    expect(of([box(Array(9).fill(300)), box(Array(18).fill(310))])).toHaveLength(18)
    expect(of([box([300, 310])])).toBeNull()
    expect(of([])).toBeNull()
  })
})
