/**
 * Works out which green is which hole when a map has no hole numbers, by fitting
 * the map to the course's scorecard. Pure — no Dexie, network or React.
 *
 * Every hole on the card is given a green and its tees so that, over the round,
 *  - the mapped lengths fit the card's yardages (all its tee sets, not just one), and
 *  - each green is a believable walk from the next tee.
 * Which tees play to which green was itself worked out from the map, so a hole may
 * also swap to other tees when the card clearly prefers them.
 *
 * The scores are log-likelihood ratios counted from courses whose holes are drawn
 * and numbered (how often a length error or walk is seen for the right hole, over
 * how often for a wrong one). A hole is only given a number when every rival answer
 * is much worse; see docs/COURSE-MAPS.md for how often that is right.
 */
import type { ApiCourse } from '@/api/types'
import {
  allTeeYards,
  hasSeveralLoops,
  toYards,
  type CourseMap,
  type GreenPicks,
  type MapHole,
  type Pt,
} from './courseMap'

export interface CardHole {
  par: number
  /** Yardages from every tee set, longest first. Empty when the card has none. */
  yards: number[]
}

/** The card as a list of holes in playing order, or null when it can't be used. */
export function cardHoles(course: ApiCourse): CardHole[] | null {
  const boxes = [...(course.tees?.male ?? []), ...(course.tees?.female ?? [])].filter((t) => t.holes?.length)
  const count = Math.max(0, ...boxes.map((t) => t.holes.length))
  if (count !== 9 && count !== 18) return null
  const full = boxes.filter((t) => t.holes.length === count)
  return full[0].holes.map((h, i) => ({
    par: h.par,
    yards: [...new Set(full.map((t) => t.holes[i].yardage).filter((y) => y > 0))].sort((a, b) => b - a),
  }))
}

// --- Candidates: a green with the tees that may play to it ------------------

export interface Candidate {
  green: number
  hole: MapHole
  /** Yards from each tee, longest first. */
  yards: number[]
  /** Which of the map's tee groups it uses. */
  groups: number[]
  /** Cost of believing this pairing before looking at the card. */
  prior: number
}

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y)

function middleOf(ring: Pt[]): Pt {
  const n = ring.length || 1
  return { x: ring.reduce((s, p) => s + p.x, 0) / n, y: ring.reduce((s, p) => s + p.y, 0) / n }
}

/** Tee boxes closer together than this belong to one hole's tees. */
const TEE_GROUP_M = 22

function groupTees(tees: Pt[]): Pt[][] {
  const left = new Set(tees)
  const groups: Pt[][] = []
  for (const first of tees) {
    if (!left.delete(first)) continue
    const group = [first]
    for (let i = 0; i < group.length; i++) {
      for (const t of left) {
        if (dist(group[i], t) <= TEE_GROUP_M) {
          left.delete(t)
          group.push(t)
        }
      }
    }
    groups.push(group)
  }
  return groups
}

/** What each departure from the map as drawn costs, on the scale of {@link SCORE}; tuned on drawn courses. */
export const COST = {
  /** Another hole's tees play to this green. */
  swap: 7,
  /** The green had no hole at all. */
  noHole: 2.5,
  practice: 3,
  /** A hole on the card has no green on the map. */
  skip: 4.5,
  shareTee: 3,
  /** Only one group of the hole's tees is really its own. */
  part: 7,
  /** A group of tees nearby belongs to it too. */
  join: 5,
  /** No tees are drawn. */
  bare: 1,
  /** Weights of the lengths and the walks. */
  yard: 1,
  walk: 1,
}

export function candidatesOf(map: CourseMap): { cands: Candidate[]; groups: Pt[][] } {
  const groups = groupTees([...map.tees.map(middleOf), ...map.holes.flatMap((h) => h.tees)])
  const near = (p: Pt) => groups.findIndex((g) => g.some((t) => dist(t, p) < 1))
  const cands: Candidate[] = []
  for (const hole of map.holes) {
    const own = [...new Set(hole.tees.map(near))]
    const practice = map.greens[hole.green].practice
    cands.push({
      green: hole.green,
      hole,
      yards: allTeeYards(map, hole).map((t) => t.middle),
      groups: own,
      prior: (practice ? COST.practice : 0) + (hole.tees.length ? 0 : COST.bare),
    })
    // Tees of its own that belong to another hole, and tees of its own that were missed.
    if (own.length > 1) {
      for (const i of own) {
        const part = { ...hole, tees: hole.tees.filter((t) => near(t) === i) }
        cands.push({
          green: hole.green,
          hole: part,
          yards: allTeeYards(map, part).map((t) => t.middle),
          groups: [i],
          prior: COST.part + (practice ? COST.practice : 0),
        })
      }
    }
    groups.forEach((tees, i) => {
      if (!hole.tees.length || own.includes(i)) return
      if (!tees.some((t) => hole.tees.some((h) => dist(t, h) < 90))) return
      const more = { ...hole, tees: [...hole.tees, ...tees] }
      cands.push({
        green: hole.green,
        hole: more,
        yards: allTeeYards(map, more).map((t) => t.middle),
        groups: [...own, i],
        prior: COST.join + (practice ? COST.practice : 0),
      })
    })
  }
  for (const green of map.greens) {
    const own = map.holes.filter((h) => h.green === green.index)
    const used = new Set(own.flatMap((h) => h.tees.map(near)))
    groups.forEach((tees, i) => {
      if (used.has(i)) return
      const d = dist(middleOf(tees), green.centre)
      if (d < 60 || d > 620) return
      const hole: MapHole = {
        number: null,
        green: green.index,
        tees: [...tees].sort((a, b) => dist(b, green.centre) - dist(a, green.centre)),
        line: [],
      }
      hole.line = [hole.tees[0], green.centre]
      cands.push({
        green: green.index,
        hole,
        yards: hole.tees.map((t) => toYards(map, dist(t, green.centre))),
        groups: [i],
        prior: COST.swap + (green.practice ? COST.practice : own.length ? 0 : COST.noHole),
      })
    })
  }
  return { cands, groups }
}

// --- How well things fit ----------------------------------------------------

/** Bin i lies below edge i; the last beyond all of them. */
export const binOf = (edges: readonly number[], v: number) => {
  let i = 0
  while (i < edges.length && v >= edges[i]) i++
  return i
}

/** Where `v` falls between the middles of two bins: the lower bin and the share of the upper. */
function between(edges: readonly number[], v: number): [number, number] {
  const mid = (i: number) =>
    i === 0 ? edges[0] : i === edges.length ? edges[i - 1] : (edges[i - 1] + edges[i]) / 2
  let i = 0
  while (i < edges.length && v >= mid(i + 1)) i++
  if (i === edges.length || v <= mid(i)) return [i, 0]
  return [i, (v - mid(i)) / (mid(i + 1) - mid(i))]
}

/** Longest mapped tee minus longest on the card, yards. */
export const OVER = [-60, -35, -20, -10, -4, 4, 10, 20, 35, 60] as const
/** Mean gap between each yardage on the card and the nearest mapped tee, and back. */
export const GAP = [3, 6, 10, 18, 35] as const

export function yardGaps(mapYards: number[], cardYards: number[]): [over: number, gap: number] {
  const gap = (from: number[], to: number[]) =>
    from.reduce((s, a) => s + Math.min(60, ...to.map((b) => Math.abs(a - b))), 0) / from.length
  return [mapYards[0] - cardYards[0], (gap(mapYards, cardYards) + gap(cardYards, mapYards)) / 2]
}

function yardScore([over, gap]: [number, number]): number {
  const t = SCORE.yard
  const [i, u] = between(OVER, over)
  const [j, v] = between(GAP, gap)
  const row = (r: number[]) => r[j] * (1 - v) + (v && r[j + 1] * v)
  return row(t[i]) * (1 - u) + (u && row(t[i + 1]) * u)
}

/** Green to next tee, metres. */
export const WALK = [25, 40, 60, 80, 110, 150, 210, 300, 450, 700] as const

/** How far to the nearest of the next hole's tees, and how many other tee groups are nearer. */
export function walkBins(map: CourseMap, groups: Pt[][], from: number, to: Candidate): [number, number] {
  const c = map.greens[from].centre
  const d = Math.min(...to.hole.tees.map((t) => dist(t, c)))
  let nearer = 0
  groups.forEach((g, i) => {
    if (!to.groups.includes(i) && g.some((t) => dist(t, c) < d)) nearer++
  })
  return [binOf(WALK, d), Math.min(4, nearer)]
}

/**
 * Log-likelihood ratios counted from drawn and numbered courses; positive speaks for
 * it. `yard` is indexed [OVER][GAP], the walks [WALK][nearer tee groups]: to the next
 * tee, from green 9 to tee 10 (`turn`), from the last green to the first tee
 * (`close`) and from green 9 to the first tee (`nine`).
 */
export const SCORE: Record<'yard' | 'walk' | 'turn' | 'close' | 'nine', number[][]> = {
  yard: [
    [-0.7, -0.7, 1.5, 1.4, -0.4, -1.9],
    [-0.7, 2.3, 2.4, 0.6, -0.5, 0.2],
    [-0.7, 2.7, 1.9, 0.6, 0.6, 0.4],
    [1.9, 3.3, 2.1, 1.3, 1.3, -1],
    [3.5, 3.5, 2.3, 1.7, 1.7, -0.9],
    [4.1, 3.2, 2, 1.6, 1.7, -1],
    [1.3, 2.2, 0.9, 0.3, 0, -1],
    [0.9, 1.4, 0.2, -0.1, -0.5, -0.2],
    [-0.7, 1.6, 1, -0.5, -0.6, -1.3],
    [-0.7, 0.4, 1.1, -0.8, -1.8, -1.9],
    [-0.7, -0.7, 1.1, 0.9, -1.8, -3.2],
  ],
  walk: [
    [3, 0, 0, 0, 0],
    [3.6, 2.4, 0.7, 0, 0],
    [3.6, 2.3, 1.8, 1.1, -0.8],
    [3.4, 2.3, 1.8, 1.8, 0.8],
    [3.5, 2, 1.6, 1.6, 1.1],
    [3.4, 1.8, 1.3, 0.9, 0.5],
    [3.2, 1.2, 0.4, 0.4, -0.3],
    [2.2, 0.2, -0.4, -0.9, -1.4],
    [-1.1, -0.9, -0.5, -0.7, -2.5],
    [-0.8, -0.9, -0.2, -1.1, -3.5],
    [-0.6, -0.7, -0.8, -0.6, -5.2],
  ],
  turn: [
    [3.3, 2.1, 2.2, 2.2, 2.2],
    [2.3, 1.7, 1.9, 2.1, 2.2],
    [2.6, 1.6, 2, 1.3, 2],
    [2.4, 1.7, 1.8, 2.1, 0.6],
    [2.7, 2, 1.8, 1.8, 1.1],
    [3.1, 1.8, 2.1, 1.7, 1.5],
    [3.3, 2.1, 1.4, 1.5, 0.8],
    [3.4, 2, 1.8, 1.6, 0.2],
    [1.7, 0.8, 1, 0.2, -0.8],
    [2, 1.9, 1.5, 0.6, -2.3],
    [2.2, 2.1, 2, 2.2, -3.1],
  ],
  close: [
    [1.3, 2.1, 2.2, 2.2, 2.2],
    [1.8, 1.7, 1.9, 2.1, 2.2],
    [2.4, 2.4, 0.9, 1.3, 2],
    [2.7, 2.1, 1.7, 1, 0.6],
    [2.6, 2.2, 2, 1.5, 1.2],
    [3.6, 2.4, 1.8, 1.8, 0.9],
    [3.6, 2.4, 1.7, 1.7, 0.7],
    [2.8, 2, 1.5, 1.5, 0.2],
    [1.7, 0.8, 1.5, -0.8, -1],
    [2, 1.9, 1.5, 0.6, -2.4],
    [2.2, 2.1, 2, 2.2, -3],
  ],
  nine: [
    [2.9, 2.1, 2.2, 2.2, 2.2],
    [2.4, 1.7, 1.9, 2.1, 2.2],
    [2.9, 2, 0.9, 1.3, 2],
    [2.9, 1.6, 1.8, 1, 0.6],
    [2.9, 2.1, 2, 0.9, 0.9],
    [3.7, 2.3, 1.7, 1.4, 0.6],
    [3.2, 2, 1.6, 0.9, 0.6],
    [3.2, 2, 0.7, 1, -0.3],
    [1.7, 1.9, -0.1, -0.8, -1.4],
    [2, 1.9, 1.5, 0.6, -2.2],
    [2.2, 2.1, 2, 2.2, -1.4],
  ],
}

// --- Search -----------------------------------------------------------------

export interface Plan {
  cost: number
  /** Index into the candidates for each hole on the card, -1 where none is given. */
  at: number[]
}

export interface Problem {
  cands: Candidate[]
  /** Candidates worth trying at each hole, with their cost there. */
  choices: { c: number; cost: number }[][]
  walk: Float64Array
  turn: Float64Array
  close: Float64Array
  nine: Float64Array
}

const BEAM = 200
const TRIES = 24

/** Cost of leaving a drawn loop in the middle of a nine. */
function strayed(a: MapHole, b: MapHole): number {
  if (!isDrawn(a) || !isDrawn(b)) return 0
  return a.loop === b.loop && b.number === a.number! + 1 ? 0 : 12
}

export const isDrawn = (h: MapHole) => h.number !== null && !h.worked

export function setUp(
  map: CourseMap,
  card: CardHole[],
  allowed: (hole: number, c: Candidate) => boolean = () => true,
  shift = 0,
): Problem {
  const { cands, groups } = candidatesOf(map)
  const n = cands.length
  const choices = card.map(({ yards }, i) =>
    cands
      .flatMap((c, k) => {
        if (!allowed(i + 1, c)) return []
        if (!yards.length || !c.yards.length) return [{ c: k, cost: c.prior }]
        const [over, gap] = yardGaps(c.yards, yards)
        return [{ c: k, cost: c.prior - COST.yard * yardScore([over - shift, gap]) }]
      })
      .sort((a, b) => a.cost - b.cost)
      .filter((x, k, all) => k < TRIES && x.cost < all[0].cost + 10),
  )
  const table = () => new Float64Array(n * n)
  const p: Problem = { cands, choices, walk: table(), turn: table(), close: table(), nine: table() }
  const used = new Set(choices.flat().map((x) => x.c))
  for (const a of used) {
    for (const b of used) {
      if (!cands[b].hole.tees.length || cands[a].green === cands[b].green) continue
      const [d, r] = walkBins(map, groups, cands[a].green, cands[b])
      const shared = cands[a].groups.some((g) => cands[b].groups.includes(g)) ? COST.shareTee : 0
      p.walk[a * n + b] = shared + strayed(cands[a].hole, cands[b].hole) - COST.walk * SCORE.walk[d][r]
      p.turn[a * n + b] = shared - 0.7 * COST.walk * SCORE.turn[d][r]
      p.close[a * n + b] = shared - 0.7 * COST.walk * SCORE.close[d][r]
      p.nine[a * n + b] = -0.7 * COST.walk * SCORE.nine[d][r]
    }
  }
  return p
}

interface State {
  cost: number
  last: number
  first: number
  /** Greens used so far, as bits. */
  g0: number
  g1: number
  g2: number
  before: State | null
}

const BITS = 30
/** More greens than this on one map is a resort we can't sort out. */
export const MAX_GREENS = 3 * BITS

/** Cheapest plan found, by beam search along the card. `ban` keeps one green off one hole. */
export function solve(p: Problem, ban?: { hole: number; green: number }, width = BEAM): Plan {
  const n = p.cands.length
  const holes = p.choices.length
  const P1 = 2 ** 20
  let beam: State[] = [{ cost: 0, last: -1, first: -1, g0: 0, g1: 0, g2: 0, before: null }]
  for (let i = 0; i < holes; i++) {
    // States with the same last hole and greens used have the same future: keep the cheaper.
    const next = new Map<number, State>()
    let worst = Infinity
    const add = (cost: number, last: number, from: State, g: number) => {
      let { g0, g1, g2 } = from
      if (g >= 2 * BITS) g2 |= 1 << (g - 2 * BITS)
      else if (g >= BITS) g1 |= 1 << (g - BITS)
      else if (g >= 0) g0 |= 1 << g
      const k =
        ((Math.imul(g0, 0x9e3779b1) ^ Math.imul(g1, 0x85ebca6b) ^ Math.imul(last + 2, 0xc2b2ae35)) >>> 0) * P1 +
        ((Math.imul(g1 ^ (g2 * 31), 0x27d4eb2f) ^ Math.imul(g0, 0x165667b1)) >>> 12)
      const old = next.get(k)
      if (!old || cost < old.cost) {
        next.set(k, { cost, last, first: i === 0 ? last : from.first, g0, g1, g2, before: from })
      }
    }
    const step = i === 9 ? p.turn : p.walk
    for (const s of beam) {
      if (s.cost > worst) break
      add(s.cost + COST.skip, -1, s, -1)
      for (const { c, cost } of p.choices[i]) {
        const g = p.cands[c].green
        if (g >= 2 * BITS ? s.g2 & (1 << (g - 2 * BITS)) : g >= BITS ? s.g1 & (1 << (g - BITS)) : s.g0 & (1 << g)) continue
        if (ban && ban.hole === i && ban.green === g) continue
        let t = s.cost + cost
        if (s.last >= 0) t += step[s.last * n + c]
        const first = i === 0 ? c : s.first
        if (i === holes - 1 && first >= 0 && holes > 1) t += p.close[c * n + first]
        if (i === 8 && holes === 18 && first >= 0) t += p.nine[c * n + first]
        add(t, c, s, g)
      }
      if (next.size > 20 * width) worst = beam[0].cost + 25
    }
    beam = [...next.values()].sort((a, b) => a.cost - b.cost).slice(0, width)
  }
  const at: number[] = []
  for (let s: State | null = beam[0]; s?.before; s = s.before) at.push(s.last)
  return { cost: beam[0].cost, at: at.reverse() }
}

// --- The whole card ---------------------------------------------------------

export interface Fit extends Problem {
  plan: Plan
  /** How much worse the card fits if this hole's green were another one, or not on the map. */
  margins: number[]
  /** How well lengths fit at each hole, as a score. */
  lengths: number[]
}

const ALT_BEAM = 80
const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1]

/** Fits a card to a map. Yields between steps of some tens of milliseconds, so callers can take turns. */
export function* fitCard(
  map: CourseMap,
  card: CardHole[],
  allowed?: (hole: number, c: Candidate) => boolean,
): Generator<void, Fit> {
  let p = setUp(map, card, allowed)
  let plan = solve(p)
  yield
  // Maps often miss the back tees on every hole, or a card is a few yards out all round.
  const over = plan.at.flatMap((c, i) =>
    c >= 0 && p.cands[c].yards.length && card[i].yards.length ? [p.cands[c].yards[0] - card[i].yards[0]] : [],
  )
  const shift = over.length ? Math.max(-60, Math.min(60, median(over))) : 0
  if (Math.abs(shift) > 6) {
    const q = setUp(map, card, allowed, shift)
    const other = solve(q)
    yield
    if (other.cost < plan.cost) [p, plan] = [q, other]
  }
  const narrow = solve(p, undefined, ALT_BEAM)
  if (narrow.cost < plan.cost) plan = narrow
  const margins: number[] = []
  const lengths: number[] = []
  for (let i = 0; i < card.length; i++) {
    const c = plan.at[i]
    if (c < 0) {
      margins.push(0)
      lengths.push(0)
      continue
    }
    margins.push(solve(p, { hole: i, green: p.cands[c].green }, ALT_BEAM).cost - plan.cost)
    lengths.push(p.cands[c].prior - p.choices[i].find((x) => x.c === c)!.cost)
    yield
  }
  return { ...p, plan, margins, lengths }
}

/** What we can say about a course's hole numbers beyond what is drawn. */
export interface Numbering {
  /** Holes we are sure enough of, by number on the card. */
  holes: Map<number, MapHole>
  /** Holes whose drawn number points to a different green than the card does. */
  clash: number[]
}

const clamp = (v: number, top: number) => Math.max(0, Math.min(v, top))

/**
 * Chance that each hole's number is right, 0 where none is given. A logistic fit on
 * drawn courses (docs/COURSE-MAPS.md). `playing` is how many greens have a hole.
 */
export function chances(fit: Fit, playing: number): number[] {
  const n = fit.plan.at.length
  const given = fit.plan.at.flatMap((c, i) => (c >= 0 ? [i] : []))
  if (!given.length) return fit.plan.at.map(() => 0)
  const margins = given.map((i) => fit.margins[i]).sort((a, b) => a - b)
  const middle = (margins[(margins.length - 1) >> 1] + margins[margins.length >> 1]) / 2
  const fits = given.reduce((s, i) => s + fit.lengths[i], 0) / given.length
  return fit.plan.at.map((c, i) => {
    if (c < 0) return 0
    const beside = [i - 1, i + 1].filter((j) => j >= 0 && j < n)
    const margin = clamp(fit.margins[i], 20)
    // Many holes with one and the same margin hang together: one rival answer, such
    // as the nines the other way round, would change them all.
    const together = margins.filter((m) => Math.abs(m - fit.margins[i]) < 0.05).length / n
    const score =
      -4.781 +
      0.3793 * margin +
      0.1458 * Math.min(middle, 15) +
      0.7434 * fits +
      3.2588 * (given.length / n) +
      0.2407 * fit.lengths[i] +
      0.0447 * Math.min(15, ...beside.map((j) => fit.margins[j])) -
      0.0857 * Math.min(fit.cands[c].prior, 8) -
      0.3218 * together +
      0.1618 * Math.min(...beside.map((j) => (fit.plan.at[j] < 0 ? -2 : fit.lengths[j]))) -
      0.6935 * Math.min((playing - given.length) / n, 1) -
      0.3932 * together * margin
    return 1 / (1 + Math.exp(-score))
  })
}

/** A number is shown from this chance up... */
const SURE = 0.975
/** ...or from this one, once most of the course is sure. */
const SURE_IN_COMPANY = 0.88
const COMPANY = 0.7
/** Fewer greens with a hole than this share of the card, and too much is missing to tell. */
const ENOUGH_GREENS = 0.85

/** The card must fit this much better another way before drawn numbers are called wrong. */
export const CLASH = 25

/**
 * Number a map's holes from the scorecard. Drawn numbers and the player's own picks
 * are taken as given; a hole we can't be sure of is left out. Yields between short
 * steps (a second or so in all on a phone), so it can run without freezing the app.
 */
export function* numberHoles(
  map: CourseMap,
  fullCard: CardHole[],
  picks: GreenPicks = {},
): Generator<void, Numbering> {
  const none: Numbering = { holes: new Map(), clash: [] }
  const playing = new Set(map.holes.map((h) => h.green).filter((g) => !map.greens[g].practice)).size
  // Nine greens carded as 18: fit one nine that has both sets of yardages.
  const twice =
    fullCard.length === 18 &&
    playing <= 12 &&
    fullCard.slice(0, 9).filter((h, i) => h.par === fullCard[i + 9].par).length >= 7
  const card = twice
    ? fullCard.slice(0, 9).map((h, i) => ({
        par: h.par,
        yards: [...new Set([...h.yards, ...fullCard[i + 9].yards])].sort((a, b) => b - a),
      }))
    : fullCard
  if (map.greens.length > MAX_GREENS || playing < ENOUGH_GREENS * card.length) return none
  if (card.filter((h) => h.yards.length).length < 0.9 * card.length) return none

  const several = hasSeveralLoops(map)
  const drawn = map.holes.filter(isDrawn)
  const at = (hole: number) => (twice ? ((hole - 1) % 9) + 1 : hole)
  const picked = new Map<number, number>()
  for (const [hole, id] of Object.entries(picks)) {
    const green = map.greens.find((g) => g.id === id)
    if (green && Number(hole) <= fullCard.length) picked.set(at(Number(hole)), green.index)
  }
  const pickedGreens = new Set(picked.values())
  const numbered = new Set(drawn.map((h) => h.number))
  const allowed = (hole: number, c: Candidate) => {
    const pick = picked.get(hole)
    if (pick !== undefined) return pick === c.green
    if (pickedGreens.has(c.green)) return false
    const own = drawn.filter((h) => h.green === c.green)
    if (own.length) {
      return own.some((h) => (several ? (h.number! - hole) % 9 === 0 : h.number === hole))
    }
    return several || !numbered.has(hole)
  }
  const open = card.some((_, i) => several || !(numbered.has(i + 1) || picked.has(i + 1)))
  const holes: Numbering['holes'] = new Map()
  if (open) {
    const fit = yield* fitCard(map, card, drawn.length || picked.size ? allowed : undefined)
    const chance = chances(fit, playing)
    const most = chance.filter((p) => p >= SURE).length >= COMPANY * card.length
    fit.plan.at.forEach((c, i) => {
      const known = picked.has(i + 1) || (!several && numbered.has(i + 1))
      if (c < 0 || known || chance[i] < (most ? SURE_IN_COMPANY : SURE)) return
      const { green, tees, line, par } = fit.cands[c].hole
      for (const number of twice ? [i + 1, i + 10] : [i + 1]) {
        holes.set(number, { number, worked: true, green, tees, line, par })
      }
    })
  }
  if (several || drawn.length < 0.7 * card.length) return { holes, clash: [] }

  if (twice) {
    for (const h of drawn) {
      if (!numbered.has(h.number! + 9)) holes.set(h.number! + 9, { ...h, number: h.number! + 9, worked: true })
    }
  }
  const asDrawn = solve(setUp(map, card, (n, c) => c.hole.number === n && isDrawn(c.hole)))
  yield
  const p = setUp(map, card)
  const free = solve(p)
  const clash =
    asDrawn.cost - free.cost < CLASH
      ? []
      : free.at.flatMap((c, i) => {
          const own = drawn.filter((h) => h.number === i + 1)
          return c >= 0 && own.length && own.every((h) => h.green !== p.cands[c].green) ? [i + 1] : []
        })
  return { holes, clash }
}

/** The map with worked-out holes added. Numbers guessed from the layout alone give way to them. */
export function withNumbers(map: CourseMap, { holes }: Numbering): CourseMap {
  const worked = [...holes.values()]
  const replaced = new Set(worked.map((h) => h.green))
  return {
    ...map,
    holes: [
      ...map.holes
        .filter((h) => isDrawn(h) || !replaced.has(h.green))
        .map((h) => (h.worked ? { ...h, number: null, worked: undefined } : h)),
      ...worked,
    ],
  }
}
