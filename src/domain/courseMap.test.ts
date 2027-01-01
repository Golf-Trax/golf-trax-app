import { describe, expect, it } from 'vitest'
import { FIXTURE_MAP } from '@/test/courseMapFixture'
import {
  allTeeYards,
  approachDirection,
  bearing,
  contours,
  decodeHeights,
  disagreesWithCard,
  findHole,
  greenYards,
  isUsableCourseMap,
  parseCourseMap,
  playsLike,
  riseFromTee,
  slopeAt,
  slopeField,
  teeForCard,
  toLatLon,
  toLocal,
  type MapHole,
} from './courseMap'

const map = parseCourseMap(FIXTURE_MAP)
const YD = 0.9144 * map.scale

describe('heights and slopes', () => {
  // Written by pipeline/mapper.py: encode() and plane_slope() on a bumpy 9 x 8 patch.
  const patch = {
    x: 0, y: 80, w: 9, h: 8, b: 10000,
    z: 'AA4F+fX6BQ4O/QsE/Pj8BAsL/QQCAQABAgQE/fwBBggGAfz8/ff/Cg4K//f3/ff/Cg4K//f3/fwBBggGAfz8/QQDAAAAAwQE',
  }
  const percent = [
    [5.9715, 4.3658, 2.1601, 1.8531, 2.663],
    [5.9409, 5.8272, 4.6083, 2.5951, 1.2167],
    [4.9241, 6.9236, 6.5496, 3.6341, 2.4033],
    [3.6114, 6.4945, 6.8715, 4.956, 3.8321],
  ]
  const degrees = [
    [197.343, 196.775, 216.339, 263.182, 252.518],
    [205.098, 225.834, 245.103, 256.178, 205.301],
    [217.242, 240.399, 246.801, 235.085, 161.565],
    [235.606, 246.593, 240.152, 216.962, 168.866],
  ]

  it('decodes the pipeline’s height patch', () => {
    const row3 = Array.from(decodeHeights(patch).v.slice(27, 36))
    const want = [99.91, 99.87, 99.88, 99.94, 100.02, 100.08, 100.09, 100.05, 100.01]
    row3.forEach((v, i) => expect(v).toBeCloseTo(want[i], 9))
  })

  it('matches the pipeline’s slope and downhill direction', () => {
    const f = slopeField(decodeHeights(patch))
    percent.forEach((row, r) =>
      row.forEach((p, c) => {
        const s = slopeAt(f, { x: c + 2.5, y: 8 - (r + 2.5) })
        // The last row and column sit beside unmeasured cells, which a blend can't cross.
        if (r === 3 || c === 4) return expect(s).toBeNull()
        expect(s!.percent).toBeCloseTo(p, 3)
        expect(bearing(s!.downhill)).toBeCloseTo(degrees[r][c], 2)
      }),
    )
  })

  it('points downhill on an even slope', () => {
    const [east, north] = map.greens.map((g) => slopeAt(slopeField(decodeHeights(g.raw)), g.centre)!)
    expect(east.percent).toBeCloseTo(2, 6)
    expect(east.downhill.x).toBeCloseTo(-1, 6)
    expect(north.percent).toBeCloseTo(3, 6)
    expect(north.downhill.y).toBeCloseTo(-1, 6)
  })

  it('rejects a patch of the wrong length', () => {
    expect(() => decodeHeights({ ...patch, h: 9 })).toThrow()
  })

  it('draws contours where the height crosses each level', () => {
    const lines = contours(decodeHeights(map.greens[0].raw), 0.1) // 2% east: one line every 5 m
    const levels = [...new Set(lines.map((l) => l.level.toFixed(1)))]
    expect(levels).toHaveLength(7)
    for (const { level, a, b } of lines) {
      const x = -50 + (level - 102) / 0.02
      expect(a.x).toBeCloseTo(x, 2)
      expect(b.x).toBeCloseTo(x, 2)
    }
  })
})

describe('positions', () => {
  it('goes from latitude/longitude to the local frame and back', () => {
    const at = toLatLon(map, { x: 120, y: -80 })
    const p = toLocal(map, at.lat, at.lon)
    expect(p.x).toBeCloseTo(120, 4)
    expect(p.y).toBeCloseTo(-80, 4)
  })
})

describe('yardages', () => {
  it('measures front, middle and back along the line through the centre', () => {
    const y = greenYards(map, map.greens[0], { x: -150, y: 50 })! // due west, 100 m out
    expect(y.front).toBeCloseTo(85 / YD, 2)
    expect(y.middle).toBeCloseTo(100 / YD, 6)
    expect(y.back).toBeCloseTo(115 / YD, 2)
  })

  it('has nothing to give on the green', () => {
    expect(greenYards(map, map.greens[0], { x: -55, y: 52 })).toBeNull()
  })

  it('follows the dogleg from each tee', () => {
    const [back, front] = allTeeYards(map, map.holes[0])
    expect(back.middle).toBeCloseTo(350 / YD, 4)
    expect(back.front).toBeCloseTo(335 / YD, 2)
    expect(front.middle).toBeCloseTo(320 / YD, 4)
    expect(back.straight).toBe(false)
  })

  it('skips corners behind a forward tee', () => {
    const hole: MapHole = { ...map.holes[0], tees: [{ x: -150, y: 50 }] }
    expect(allTeeYards(map, hole)[0].middle).toBeCloseTo(100 / YD, 4)
  })

  it('starts from the line when no tee is drawn', () => {
    expect(allTeeYards(map, { ...map.holes[0], tees: [] })[0].middle).toBeCloseTo(350 / YD, 4)
    expect(allTeeYards(map, { ...map.holes[0], tees: [], line: [] })).toEqual([])
  })

  it('picks the tee nearest the scorecard, and notices when the card disagrees', () => {
    expect(teeForCard(map, map.holes[0], 345)!.middle).toBeCloseTo(320 / YD, 4)
    expect(teeForCard(map, map.holes[0], 0)!.middle).toBeCloseTo(350 / YD, 4) // no yardage: longest
    expect(disagreesWithCard(350, 380)).toBe(false)
    expect(disagreesWithCard(150, 380)).toBe(true)
    expect(disagreesWithCard(150, 0)).toBe(false)
  })

  it('adds climb yard for yard on one-shot holes only', () => {
    const [par3] = allTeeYards(map, map.holes[1])
    const rise = riseFromTee(map, map.holes[1], par3.tee)!
    expect(rise).toBeCloseTo(7, 1)
    expect(playsLike(par3, rise)).toBeCloseTo(par3.middle + rise / 0.9144, 6)
    expect(playsLike(allTeeYards(map, map.holes[0])[0], 2)).toBeNull()
    expect(riseFromTee(map, map.holes[1], { x: 0, y: 0 })).toBeNull()
  })

  it('knows which way play arrives', () => {
    const d = approachDirection(map, map.holes[0])!
    expect(d.x).toBeCloseTo(1, 6)
    expect(d.y).toBeCloseTo(0, 6)
  })
})

describe('findHole', () => {
  it('uses hole numbers, then the player’s own pick', () => {
    expect(findHole(map, 1)!.green.id).toBe('g1')
    expect(findHole(map, 3)).toBeNull()
    expect(findHole(map, 3, { 3: 'g3' })!.green.id).toBe('g3')
    expect(findHole(map, 1, { 1: 'g2' })!.green.id).toBe('g2')
  })

  it('reads files without holes', () => {
    const bare = parseCourseMap({ ...FIXTURE_MAP, holes: undefined })
    expect(findHole(bare, 1)).toBeNull()
    expect(findHole(bare, 1, { 1: 'g1' })).toEqual({ green: bare.greens[0], hole: null, by: 'player' })
  })

  it('will not guess between loops, and follows a pick through the nine', () => {
    const at = (loop: string, n: number, g: number) => ({ n, loop, g, t: [], l: [] })
    const loops = parseCourseMap({
      ...FIXTURE_MAP,
      holes: [at('Red', 1, 0), at('Blue', 1, 1), at('Blue', 2, 2)],
    })
    expect(findHole(loops, 1)).toBeNull()
    // Red has no hole 2 on the map, but Red may still be what they are playing.
    expect(findHole(loops, 2)).toBeNull()
    expect(findHole(loops, 2, { 1: 'g2' })!.green.id).toBe('g3')
    expect(findHole(loops, 11, { 10: 'g2' })!.green.id).toBe('g3')
    expect(findHole(loops, 2, { 1: 'g1' })).toBeNull()
  })
})

describe('findHole at clubs with more than one course', () => {
  const many = (numbers: (number | null)[], loop?: string) =>
    parseCourseMap({
      ...FIXTURE_MAP,
      greens: numbers.map((_, i) => ({ ...FIXTURE_MAP.greens[i % 3], i: `g${i + 1}` })),
      holes: numbers.map((n, g) => ({ n, g, ...(loop && { loop }), t: [{ x: 0, y: 0 }], l: [0, 0, 100, 0] })),
    })
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1)

  it('waits for the player when numbers run past 18, then counts on from their pick', () => {
    const club = many(upTo(27))
    expect(findHole(club, 1)).toBeNull()
    expect(findHole(club, 2, { 1: 'g19' })!.green.id).toBe('g20')
    expect(findHole(club, 11, { 10: 'g19' })!.green.id).toBe('g20')
    expect(findHole(club, 11, { 1: 'g19' })).toBeNull()
  })

  it('waits when a course’s worth of holes has no number', () => {
    expect(findHole(many([...upTo(9), ...Array(9).fill(null)]), 1)).toBeNull()
    expect(findHole(many([...upTo(18), null, null]), 1)!.by).toBe('map')
  })

  it('takes a worked-out hole only where the drawn numbers leave it open', () => {
    const open = many(upTo(27))
    open.holes.push({ ...open.holes[18], number: 1, worked: true })
    expect(findHole(open, 1)).toMatchObject({ green: { id: 'g19' }, by: 'worked' })
    const plain = many(upTo(18))
    plain.holes.push({ ...plain.holes[4], number: 1, worked: true })
    expect(findHole(plain, 1)).toMatchObject({ green: { id: 'g1' }, by: 'map' })
  })

  it('marks numbers the pipeline guessed from the layout', () => {
    const map = parseCourseMap({ ...FIXTURE_MAP, holes: FIXTURE_MAP.holes!.map((h) => ({ ...h, m: 'inferred' })) })
    expect(findHole(map, 1)!.by).toBe('worked')
  })
})

describe('isUsableCourseMap', () => {
  it('accepts the fixture and refuses withheld, newer or broken files', () => {
    expect(isUsableCourseMap(FIXTURE_MAP)).toBe(true)
    expect(isUsableCourseMap({ ...FIXTURE_MAP, held: 'outlines do not fit the survey' })).toBe(false)
    expect(isUsableCourseMap({ ...FIXTURE_MAP, v: 2 })).toBe(false)
    expect(isUsableCourseMap({ ...FIXTURE_MAP, greens: [{}] })).toBe(false)
    expect(isUsableCourseMap(null)).toBe(false)
    expect(isUsableCourseMap('<!doctype html>')).toBe(false)
  })

  it('refuses files that would fail while drawing', () => {
    const [g, ...rest] = FIXTURE_MAP.greens
    for (const bad of [
      { f: [{}] }, { b: [null] }, { t: [{ k: ['a', 1] }] }, { w: {} }, { holes: [null] },
      { holes: [{ n: 1, g: 0, t: [{}], l: [] }] }, { holes: [{ n: 'x', g: 0, t: [], l: [] }] },
      { greens: [{ ...g, g: { ...g.g, h: g.g.h + 1 } }, ...rest] },
      { greens: [{ ...g, g: { ...g.g, z: '*' } }, ...rest] },
    ]) {
      expect(isUsableCourseMap({ ...FIXTURE_MAP, ...bad }), JSON.stringify(bad).slice(0, 60)).toBe(false)
    }
  })
})
