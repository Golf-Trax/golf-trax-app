/**
 * Course and green maps: reading the map file, slopes, contours and yardages.
 * Pure — no Dexie, network or React. The file format is in docs/COURSE-MAPS.md.
 *
 * Everything returned here is in metres in the map's local frame (x = grid east,
 * y = grid north of the file's origin). Distances for people go through
 * {@link toYards}, which also removes the map projection's scale.
 */
import { latLonToUtm, utmScale, utmToLatLon } from './utm'

// --- File shape (integers in decimetres) ------------------------------------

/** One row of an index tile: id, name, longitude, latitude, number of greens. */
export type IndexRow = [id: string, name: string, lon: number, lat: number, greens: number]

export interface RawGreen {
  i: string
  /** Outline ring, flat x,y,... */
  p: number[]
  c: [number, number]
  /** Area, square metres. */
  a: number
  /** Height patch: top-left corner x/y, size in 1 m cells, base height (cm), deltas. */
  g: { x: number; y: number; w: number; h: number; b: number; z: string }
  /** Slope percent: median and 90th percentile. */
  s: [number, number]
  /** Share of the green sloping 3% or less. */
  f: number
  /** Height range, metres. */
  r: number
  /** Set when the outline does not look like this green (held back). */
  d?: string
}

export interface RawShape {
  k: number[]
  z?: number
}

export interface RawHole {
  n: number | null
  loop?: string
  par?: number
  /** Index into `greens`. */
  g: number
  /** Tees, longest first. */
  t: { x: number; y: number; z?: number }[]
  /** Line of play, tee to green, flat x,y,... */
  l: number[]
}

export interface RawCourseMap {
  v: 1
  id: string
  name: string
  state?: string
  lon: number
  lat: number
  /** UTM zone, then the origin's easting and northing in metres. */
  o: [number, number, number]
  laser?: [string, number]
  greens: RawGreen[]
  holes?: RawHole[]
  f?: RawShape[]
  b?: RawShape[]
  t?: RawShape[]
  w?: RawShape[]
  held?: string
}

// --- Parsed shape -----------------------------------------------------------

export interface Pt {
  x: number
  y: number
}

export interface Tee extends Pt {
  /** Height in metres, when surveyed. */
  z?: number
}

export interface MapGreen {
  index: number
  id: string
  ring: Pt[]
  centre: Pt
  /** Median and 90th-percentile slope, percent. */
  typicalSlope: number
  steepSlope: number
  /** True when the outline is doubtful: draw it, but give no slopes or yardages. */
  heldBack: boolean
  raw: RawGreen['g']
}

export interface MapHole {
  number: number | null
  loop?: string
  par?: number
  green: number
  tees: Tee[]
  line: Pt[]
}

export interface CourseMap {
  id: string
  name: string
  zone: number
  origin: { e: number; n: number }
  /** Map metres per ground metre. */
  scale: number
  surveyYear: number | null
  greens: MapGreen[]
  holes: MapHole[]
  fairways: Pt[][]
  bunkers: Pt[][]
  tees: Pt[][]
  water: Pt[][]
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isNums = (v: unknown, min: number): v is number[] =>
  Array.isArray(v) && v.length >= min && v.every(isNum)

function isRawGreen(v: unknown): v is RawGreen {
  const g = v as RawGreen | null
  return (
    !!g &&
    isNums(g.p, 6) &&
    isNums(g.c, 2) &&
    isNums(g.s, 2) &&
    !!g.g &&
    [g.g.x, g.g.y, g.g.w, g.g.h, g.g.b].every(isNum) &&
    typeof g.g.z === 'string'
  )
}

/** Whether a downloaded value is a map file this build can read and may show. */
export function isUsableCourseMap(v: unknown): v is RawCourseMap {
  const m = v as RawCourseMap | null
  return (
    !!m &&
    typeof m === 'object' &&
    m.v === 1 &&
    typeof m.id === 'string' &&
    isNums(m.o, 3) &&
    !m.held &&
    Array.isArray(m.greens) &&
    m.greens.length > 0 &&
    m.greens.every(isRawGreen)
  )
}

function points(flat: number[]): Pt[] {
  const out: Pt[] = []
  for (let i = 0; i + 1 < flat.length; i += 2) out.push({ x: flat[i] / 10, y: flat[i + 1] / 10 })
  return out
}

const shapes = (s: RawShape[] | undefined) => (s ?? []).map((v) => points(v.k))

export function parseCourseMap(raw: RawCourseMap): CourseMap {
  const [zone, e, n] = raw.o
  return {
    id: raw.id,
    name: raw.name,
    zone,
    origin: { e, n },
    scale: utmScale(e),
    surveyYear: raw.laser?.[1] || null,
    greens: raw.greens.map((g, index) => ({
      index,
      id: g.i,
      ring: points(g.p),
      centre: { x: g.c[0] / 10, y: g.c[1] / 10 },
      typicalSlope: g.s[0],
      steepSlope: g.s[1],
      heldBack: g.d !== undefined,
      raw: g.g,
    })),
    holes: (raw.holes ?? [])
      .filter((h) => raw.greens[h.g] !== undefined)
      .map((h) => ({
        number: h.n,
        loop: h.loop,
        par: h.par,
        green: h.g,
        tees: (h.t ?? []).map((t) => ({
          x: t.x / 10,
          y: t.y / 10,
          ...(isNum(t.z) ? { z: t.z / 10 } : {}),
        })),
        line: points(h.l ?? []),
      })),
    fairways: shapes(raw.f),
    bunkers: shapes(raw.b),
    tees: shapes(raw.t),
    water: shapes(raw.w),
  }
}

export function toLocal(map: CourseMap, lat: number, lon: number): Pt {
  const { e, n } = latLonToUtm(lat, lon, map.zone)
  return { x: e - map.origin.e, y: n - map.origin.n }
}

export function toLatLon(map: CourseMap, p: Pt): { lat: number; lon: number } {
  return utmToLatLon(map.origin.e + p.x, map.origin.n + p.y, map.zone)
}

const METRES_PER_YARD = 0.9144

/** Ground yards for a length measured on the map. */
export function toYards(map: Pick<CourseMap, 'scale'>, mapMetres: number): number {
  return mapMetres / map.scale / METRES_PER_YARD
}

// --- Heights and slopes -----------------------------------------------------

/** 1 m cells, row 0 at the north edge. Cell (r, c) is centred at (x0 + c + 0.5, y0 - r - 0.5). */
export interface Grid {
  x0: number
  y0: number
  w: number
  h: number
  v: Float64Array
}

/** Heights in metres from the file's west-neighbour (first column: north-neighbour) deltas. */
export function decodeHeights(g: RawGreen['g']): Grid {
  const bytes = atob(g.z)
  const v = new Float64Array(g.w * g.h)
  if (bytes.length !== v.length) throw new Error('Height patch has the wrong length')
  const delta = (i: number) => (bytes.charCodeAt(i) << 24) >> 24
  let first = g.b
  for (let r = 0; r < g.h; r++) {
    first += delta(r * g.w)
    let cur = first
    v[r * g.w] = cur / 100
    for (let c = 1; c < g.w; c++) {
      cur += delta(r * g.w + c)
      v[r * g.w + c] = cur / 100
    }
  }
  return { x0: g.x / 10, y0: g.y / 10, w: g.w, h: g.h, v }
}

export interface SlopeField extends Omit<Grid, 'v'> {
  /** Rise per metre towards the east and north; NaN in the outer two cells. */
  gx: Float64Array
  gy: Float64Array
}

/**
 * Gradient of the least-squares plane over each 5 x 5 m window. Must match
 * `plane_slope` in pipeline/mapper.py: it is the definition of slope everywhere.
 */
export function slopeField(z: Grid): SlopeField {
  const { w, h, v } = z
  const gx = new Float64Array(w * h).fill(NaN)
  const gy = new Float64Array(w * h).fill(NaN)
  for (let r = 2; r < h - 2; r++) {
    for (let c = 2; c < w - 2; c++) {
      let sx = 0
      let sy = 0
      for (let i = -2; i <= 2; i++) {
        for (let j = -2; j <= 2; j++) {
          const q = v[(r + i) * w + c + j]
          sx += j * q
          sy -= i * q
        }
      }
      gx[r * w + c] = sx / 50 // sum of x² over the window
      gy[r * w + c] = sy / 50
    }
  }
  return { x0: z.x0, y0: z.y0, w, h, gx, gy }
}

export interface Slope {
  percent: number
  /** Unit vector pointing downhill. */
  downhill: Pt
}

/** Slope at a point, blended between the four nearest cells; null off the surveyed patch. */
export function slopeAt(f: SlopeField, p: Pt): Slope | null {
  const c = p.x - f.x0 - 0.5
  const r = f.y0 - p.y - 0.5
  const c0 = Math.floor(c)
  const r0 = Math.floor(r)
  if (c0 < 0 || r0 < 0 || c0 + 1 >= f.w || r0 + 1 >= f.h) return null
  const tc = c - c0
  const tr = r - r0
  const i = r0 * f.w + c0
  const mix = (a: Float64Array) =>
    (a[i] * (1 - tc) + a[i + 1] * tc) * (1 - tr) + (a[i + f.w] * (1 - tc) + a[i + f.w + 1] * tc) * tr
  const gx = mix(f.gx)
  const gy = mix(f.gy)
  const m = Math.hypot(gx, gy)
  if (Number.isNaN(m)) return null
  return { percent: m * 100, downhill: m === 0 ? { x: 0, y: 0 } : { x: -gx / m, y: -gy / m } }
}

/** Downhill bearing in degrees clockwise from grid north. */
export function bearing(d: Pt): number {
  return ((Math.atan2(d.x, d.y) * 180) / Math.PI + 360) % 360
}

export function heightAt(z: Grid, p: Pt): number | null {
  const c = Math.floor(p.x - z.x0)
  const r = Math.floor(z.y0 - p.y)
  return c < 0 || r < 0 || c >= z.w || r >= z.h ? null : z.v[r * z.w + c]
}

export interface ContourSegment {
  level: number
  a: Pt
  b: Pt
}

/** Height lines every `interval` metres, as loose segments (marching squares on cell centres). */
export function contours(z: Grid, interval: number): ContourSegment[] {
  const out: ContourSegment[] = []
  const at = (r: number, c: number) => z.v[r * z.w + c]
  for (let r = 0; r + 1 < z.h; r++) {
    for (let c = 0; c + 1 < z.w; c++) {
      const corner = [at(r, c), at(r, c + 1), at(r + 1, c + 1), at(r + 1, c)]
      const lo = Math.min(...corner)
      const hi = Math.max(...corner)
      for (let k = Math.floor(lo / interval) + 1; k * interval <= hi; k++) {
        // The nudge keeps a level off exact (centimetre) heights, so every crossing is clean.
        const level = k * interval - 1e-6
        const hits: Pt[] = []
        for (let e = 0; e < 4; e++) {
          const a = corner[e]
          const b = corner[(e + 1) % 4]
          if (a < level === b < level) continue
          const t = (level - a) / (b - a)
          const [dc, dr] = [
            [t, 0],
            [1, t],
            [1 - t, 1],
            [0, 1 - t],
          ][e]
          hits.push({ x: z.x0 + c + 0.5 + dc, y: z.y0 - r - 0.5 - dr })
        }
        // Two crossings, or four at a saddle (paired in edge order).
        for (let i = 0; i + 1 < hits.length; i += 2) {
          out.push({ level: k * interval, a: hits[i], b: hits[i + 1] })
        }
      }
    }
  }
  return out
}

// --- Yardages ---------------------------------------------------------------

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y)

export function insideRing(p: Pt, ring: Pt[]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]
    const b = ring[j]
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside
    }
  }
  return inside
}

export interface GreenYards {
  front: number
  middle: number
  back: number
}

/**
 * Straight-line yards to the front edge, centre and back edge, measured along the
 * line from `from` through the green's centre. Null when standing on the green.
 */
export function greenYards(map: CourseMap, green: MapGreen, from: Pt): GreenYards | null {
  const d = dist(from, green.centre)
  if (d < 1 || insideRing(from, green.ring)) return null
  const ux = (green.centre.x - from.x) / d
  const uy = (green.centre.y - from.y) / d
  let front = Infinity
  let back = -Infinity
  green.ring.forEach((a, i) => {
    const b = green.ring[(i + 1) % green.ring.length]
    // Signed offsets of the edge's ends from the line.
    const oa = (a.y - from.y) * ux - (a.x - from.x) * uy
    const ob = (b.y - from.y) * ux - (b.x - from.x) * uy
    if (oa > 0 === ob > 0) return
    const t = oa / (oa - ob)
    const along =
      (a.x + t * (b.x - a.x) - from.x) * ux + (a.y + t * (b.y - a.y) - from.y) * uy
    if (along <= 0) return
    front = Math.min(front, along)
    back = Math.max(back, along)
  })
  if (front === Infinity) return null
  return { front: toYards(map, front), middle: toYards(map, d), back: toYards(map, back) }
}

/** The corners a player turns at between a tee and the green, starting with the tee. */
function playPath(hole: MapHole, green: MapGreen, tee: Pt): Pt[] {
  const line = [...hole.line]
  // Whatever the line does at or beside the green, the last leg aims at its centre.
  while (
    line.length > 1 &&
    (insideRing(line[line.length - 1], green.ring) || dist(line[line.length - 1], green.centre) < 30)
  ) {
    line.pop()
  }
  // Join the line at the leg nearest the tee, so forward tees skip corners behind them.
  let join = 1
  let best = Infinity
  for (let i = 0; i < line.length; i++) {
    const a = line[i]
    const b = line[i + 1] ?? green.centre
    const len2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2
    const t = len2 && Math.max(0, Math.min(1, ((tee.x - a.x) * (b.x - a.x) + (tee.y - a.y) * (b.y - a.y)) / len2))
    const d = dist(tee, { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) })
    if (d < best - 0.01) {
      best = d
      join = i + 1
    }
  }
  return [tee, ...line.slice(join)]
}

export interface TeeYards extends GreenYards {
  tee: Tee
  /** True when the hole runs straight from tee to green. */
  straight: boolean
}

/** Yards along the line of play from a tee. */
export function teeYards(map: CourseMap, hole: MapHole, tee: Tee): TeeYards | null {
  const green = map.greens[hole.green]
  const path = playPath(hole, green, tee)
  const last = greenYards(map, green, path[path.length - 1])
  if (!last) return null
  let before = 0
  for (let i = 1; i < path.length; i++) before += toYards(map, dist(path[i - 1], path[i]))
  return {
    tee,
    straight: path.length === 1,
    front: before + last.front,
    middle: before + last.middle,
    back: before + last.back,
  }
}

/** Yards from every tee, longest first. Without drawn tees, from the start of the line. */
export function allTeeYards(map: CourseMap, hole: MapHole): TeeYards[] {
  const tees: Tee[] = hole.tees.length ? hole.tees : hole.line.slice(0, 1)
  return tees
    .map((t) => teeYards(map, hole, t))
    .filter((t): t is TeeYards => t !== null)
    .sort((a, b) => b.middle - a.middle)
}

/** The tee whose length is closest to the scorecard's. */
export function teeForCard(map: CourseMap, hole: MapHole, cardYards: number): TeeYards | null {
  return allTeeYards(map, hole).reduce<TeeYards | null>(
    (best, t) =>
      !best || Math.abs(t.middle - cardYards) < Math.abs(best.middle - cardYards) ? t : best,
    null,
  )
}

/** Whether a mapped length is too far from the scorecard's to be the same hole. */
export function disagreesWithCard(mapYards: number, cardYards: number): boolean {
  return cardYards > 0 && Math.abs(mapYards - cardYards) > Math.max(25, cardYards * 0.15)
}

/** Which way play arrives at the green (unit vector), for drawing it player-up. */
export function approachDirection(map: CourseMap, hole: MapHole): Pt | null {
  const green = map.greens[hole.green]
  const start = hole.tees[0] ?? hole.line[0]
  if (!start) return null
  const path = playPath(hole, green, start)
  const from = path[path.length - 1]
  const d = dist(from, green.centre)
  return d < 1 ? null : { x: (green.centre.x - from.x) / d, y: (green.centre.y - from.y) / d }
}

/** Metres the green's centre sits above (+) or below (-) a tee. */
export function riseFromTee(map: CourseMap, hole: MapHole, tee: Tee): number | null {
  const green = map.greens[hole.green]
  if (tee.z === undefined) return null
  const top = heightAt(decodeHeights(green.raw), green.centre)
  return top === null ? null : top - tee.z
}

/** Longest shot "plays like" is offered for, in yards. */
const ONE_SHOT_YARDS = 250

/**
 * Yards a one-shot hole plays once its rise or drop is counted. An iron lands at
 * roughly 45°, so each yard of rise costs about one yard of carry. That does not
 * hold over several shots, so longer and bending holes get null.
 */
export function playsLike(t: TeeYards, riseMetres: number): number | null {
  if (!t.straight || t.middle > ONE_SHOT_YARDS) return null
  return t.middle + riseMetres / METRES_PER_YARD
}

// --- Which green belongs to a hole ------------------------------------------

/** Greens the player has pointed out, by scorecard hole number -> green id. */
export type GreenPicks = Record<number, string>

const nine = (hole: number) => Math.ceil(hole / 9)

/**
 * The green for a scorecard hole, or null when the map does not say for certain.
 * A player's own pick wins. At courses with several loops, one pick settles the
 * loop for the rest of that nine (scorecard hole 11 may be "Blue 2").
 */
export function findHole(
  map: CourseMap,
  holeNumber: number,
  picks: GreenPicks = {},
): { green: MapGreen; hole: MapHole | null } | null {
  const holeAt = (green: MapGreen, n: number) => {
    const at = map.holes.filter((h) => h.green === green.index)
    return (
      at.find((h) => h.number === n) ??
      at.find((h) => h.number === ((n - 1) % 9) + 1) ??
      (at.length === 1 ? at[0] : null)
    )
  }
  const picked = map.greens.find((g) => g.id === picks[holeNumber])
  if (picked) return { green: picked, hole: holeAt(picked, holeNumber) }

  const only = (list: MapHole[]) =>
    list.length === 1 ? { green: map.greens[list[0].green], hole: list[0] } : null
  const numbered = map.holes.filter((h) => h.number === holeNumber)
  for (const [n, id] of Object.entries(picks)) {
    if (nine(Number(n)) !== nine(holeNumber)) continue
    const green = map.greens.find((g) => g.id === id)
    const loop = green && holeAt(green, Number(n))?.loop
    if (loop === undefined) continue
    const inLoop = map.holes.filter((h) => h.loop === loop)
    return (
      only(inLoop.filter((h) => h.number === holeNumber)) ??
      only(inLoop.filter((h) => h.number === ((holeNumber - 1) % 9) + 1))
    )
  }
  // Another loop with holes in this nine could be the one being played, even if
  // its own hole of this number is missing from the map.
  const rival = map.holes.some(
    (h) => h.number !== null && nine(h.number) === nine(holeNumber) && h.loop !== numbered[0]?.loop,
  )
  return rival ? null : only(numbered)
}
