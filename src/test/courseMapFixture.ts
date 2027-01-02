/**
 * A made-up three-hole course for unit and browser tests, in the format of
 * docs/COURSE-MAPS.md. Nothing here is from a real course or from OpenStreetMap.
 *
 * Every green is a 30 x 20 m ellipse on an even slope, so the right answers can be
 * worked out by hand. Positions are metres from the origin.
 */
import type { IndexRow, RawCourseMap, RawGreen, RawHole } from '../domain/courseMap'

const dm = (m: number) => Math.round(m * 10)

/** Same scheme as `encode` in pipeline/mapper.py, for heights that never step over 127 cm. */
export function encodeHeights(cm: number[][]): { b: number; z: string } {
  let bytes = ''
  cm.forEach((row, r) =>
    row.forEach((v, c) => {
      const before = c > 0 ? row[c - 1] : r > 0 ? cm[r - 1][0] : v
      bytes += String.fromCharCode((v - before) & 255)
    }),
  )
  return { b: cm[0][0], z: btoa(bytes) }
}

/** An even slope: `east` and `north` are percent climbs in those directions. */
function green(id: string, x: number, y: number, heightM: number, east: number, north: number): RawGreen {
  const [w, h] = [38, 28]
  const left = x - w / 2
  const top = y + h / 2
  const cm = Array.from({ length: h }, (_, r) =>
    Array.from({ length: w }, (_, c) =>
      Math.round(heightM * 100 + east * (c + 0.5 - w / 2) + north * (h / 2 - r - 0.5)),
    ),
  )
  const ring = Array.from({ length: 36 }, (_, i) => {
    const a = (i * Math.PI) / 18
    return [dm(x + 15 * Math.cos(a)), dm(y + 10 * Math.sin(a))]
  }).flat()
  const slope = Math.hypot(east, north)
  return {
    i: id,
    p: ring,
    c: [dm(x), dm(y)],
    a: 471,
    g: { x: dm(left), y: dm(top), w, h, ...encodeHeights(cm) },
    s: [slope, slope],
    f: slope <= 3 ? 1 : 0,
    r: 0.6,
  }
}

const box = (x: number, y: number, w: number, h: number) =>
  [x - w / 2, y - h / 2, x + w / 2, y - h / 2, x + w / 2, y + h / 2, x - w / 2, y + h / 2].map(dm)

const HOLES: RawHole[] = [
  // Par 4: 200 m north, then 150 m east.
  {
    n: 1,
    par: 4,
    g: 0,
    t: [
      { x: dm(-200), y: dm(-150), z: dm(100) },
      { x: dm(-200), y: dm(-120), z: dm(100) },
    ],
    l: [-200, -150, -200, 50, -50, 50].map(dm),
  },
  // Par 3: 140 m north, 7 m uphill.
  { n: 2, par: 3, g: 1, t: [{ x: dm(50), y: dm(-100), z: dm(100) }], l: [50, -100, 50, 40].map(dm) },
]

export const FIXTURE_MAP: RawCourseMap = {
  v: 1,
  id: 'made-up-1',
  name: 'Sample Hollow Golf Course',
  state: 'KS',
  lon: -98.5,
  lat: 39.5,
  o: [14, 542988, 4372437],
  laser: ['MADE_UP', 2020],
  greens: [
    green('g1', -50, 50, 102, 2, 0), // climbs 2% to the east
    green('g2', 50, 40, 107, 0, 3), // climbs 3% to the north
    green('g3', 150, -60, 101, -3, -4), // 5%, no hole
  ],
  holes: HOLES,
  f: [{ k: box(-200, -20, 30, 180) }, { k: box(-130, 50, 110, 28) }],
  b: [{ k: box(-50, 30, 12, 6) }, { k: box(72, 40, 6, 12) }],
  t: [{ k: box(-200, -150, 8, 8) }, { k: box(50, -100, 8, 8) }],
  w: [{ k: box(50, -40, 60, 30) }],
}

export const FIXTURE_ROW: IndexRow = [FIXTURE_MAP.id, FIXTURE_MAP.name, -98.5, 39.5, 3]

/** Yards from the back tee of each hole of {@link UNNUMBERED_MAP}. */
export const UNNUMBERED_YARDS = [380, 165, 510, 400, 350, 190, 430, 540, 330]

/** Nine holes side by side, played up and down, with no hole numbers on the map. */
export const UNNUMBERED_MAP: RawCourseMap = (() => {
  const greens: RawGreen[] = []
  const holes: RawHole[] = []
  let y = 0
  UNNUMBERED_YARDS.forEach((yards, i) => {
    const x = i * 90 - 400
    const up = i % 2 === 0 ? 1 : -1
    const end = y + up * yards * 0.9144
    greens.push(green(`u${i + 1}`, x, end, 100, 2, 0))
    holes.push({
      n: null,
      m: 'inferred',
      g: i,
      t: [0, 25].map((d) => ({ x: dm(x), y: dm(y + up * d) })),
      l: [x, y, x, end].map(dm),
    })
    y = end
  })
  return { v: 1, id: 'made-up-9', name: FIXTURE_MAP.name, lon: -98.5, lat: 39.5, o: FIXTURE_MAP.o, greens, holes }
})()
