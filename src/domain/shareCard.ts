/**
 * Pure logic for the shareable post-round card.
 *
 * Two jobs, deliberately in one place:
 *
 *  - `buildShareCard` produces the numeric snapshot the card is drawn from.
 *    This is the ONLY thing sent to the server — never image bytes, and never
 *    anything identifying. The server draws the card from these numbers.
 *  - `shareHighlight` decides whether a round is worth bragging about. The same
 *    signal drives two things: the badge printed on the card, and whether the
 *    app actively prompts to share or just leaves a quiet button. Prompting
 *    after every round trains people to dismiss it, and asks them to broadcast
 *    rounds they aren't proud of.
 *
 * No Dexie, no network, no React — this is the unit-tested correctness core.
 * The server only draws and validates what is built here; there is no JS port
 * of these rules to keep in step.
 */
import type { Round } from '@/db/types'
import { computeTotals, computeRoundStats, ROUND_LENGTH_LABEL } from './round'
import { scoreTone } from './scorecard'

export type HighlightKind = 'personal-best' | 'beat-average' | 'milestone'

export interface Highlight {
  kind: HighlightKind
  /** Short second-person line for the card badge, e.g. "Your best round yet". */
  text: string
}

export interface ShareCardSnapshot {
  course: string
  place?: string
  tee: string
  /** ISO date; the server formats it for display so we don't trust a client string. */
  date: string
  pars: number[]
  scores: number[]
  /** Absolute hole numbers — a back-9 round is holes 10-18, not 1-9. */
  holeNumbers: number[]
  fairways?: { hit: number; opp: number }
  gir?: { hit: number; opp: number }
  putts?: { total: number; avg: string }
  badgeText?: string
}

/**
 * Only fully-scored rounds can be shared. A part-entered round would either
 * misrepresent the score or need caveats the card has no room for, and the
 * stats module already refuses to extrapolate one (`isScoreable`).
 */
export function isShareable(round: Round): boolean {
  return round.status === 'complete' && computeTotals(round.holes).isComplete
}

/**
 * The other rounds the golfer has played. A restore or a sync conflict can leave
 * a copy of one round under the id `{id}~N`: it is still one round. Copies of
 * `round` itself are left out, and of several copies of another the lowest score
 * counts, which makes the smaller claim.
 */
function otherRounds(round: Round, history: Round[]): Round[] {
  const original = (id: string) => id.replace(/~\d+$/, '')
  const rank = (r: Round) => {
    const totals = computeTotals(r.holes)
    return totals.isComplete ? totals.vsPar : Infinity
  }
  const others = new Map<string, Round>()
  for (const r of history) {
    const key = original(r.id)
    if (key === original(round.id) || r.status !== 'complete' || r.deletedAt) continue
    const seen = others.get(key)
    if (!seen || rank(r) < rank(seen)) others.set(key, r)
  }
  return [...others.values()]
}

/**
 * Why this round is worth posting, or null if it isn't especially.
 *
 * `history` is every completed round on the device, in any order, and may
 * include `round` itself — what `getCompletedRounds()` returns.
 *
 * The badge is read by strangers, possibly long after the round, so each claim
 * has to be true on the day it is published:
 *  - "first": no other saved round (partial ones included) was played earlier.
 *  - "best": beats every other fully scored round of the same length, including
 *    ones played since, and at least one of those was played before it.
 *  - "average": over up to 10 same-length rounds played BEFORE this one, in
 *    strokes actually taken, never rounded up.
 * Lengths are never mixed: doubling a 9-hole score is not an 18-hole round.
 *
 * Order matters: a personal best is a better brag than beating your average,
 * and both beat a scoring milestone.
 */
export function shareHighlight(round: Round, history: Round[]): Highlight | null {
  if (!isShareable(round)) return null

  const others = otherRounds(round, history)
  // A tie on the timestamp counts as earlier: claim less when unsure.
  const playedBefore = (r: Round) => r.date <= round.date

  // Without this, a new user's very first card is the one round guaranteed to
  // have no badge.
  if (!others.some(playedBefore)) {
    return { kind: 'milestone', text: 'First round tracked' }
  }

  const holeCount = round.holes.length
  const vsPar = computeTotals(round.holes).vsPar
  const comparable = others.filter(
    (r) => r.holes.length === holeCount && computeTotals(r.holes).isComplete,
  )
  const earlier = comparable.filter(playedBefore).sort((a, b) => b.date.localeCompare(a.date))
  // Only name the length when the golfer has rounds of another one.
  const length = others.some((r) => r.holes.length !== holeCount) ? `${holeCount}-hole ` : ''

  if (earlier.length > 0 && comparable.every((r) => vsPar < computeTotals(r.holes).vsPar)) {
    return { kind: 'personal-best', text: `Your best ${length}round yet` }
  }

  const sample = earlier.slice(0, 10)
  if (sample.length >= 2) {
    const total = sample.reduce((sum, r) => sum + computeTotals(r.holes).vsPar, 0)
    const strokes = Math.floor(total / sample.length - vsPar + 1e-9)
    if (strokes >= 1) {
      // "Your average" would read as today's average on an old round.
      const previous = others.some((r) => !playedBefore(r)) ? 'previous ' : ''
      return {
        kind: 'beat-average',
        text: `${strokes} better than your ${previous}${sample.length}-round ${length}average`,
      }
    }
  }

  // Three under or better is not an "eagle" to anyone reading the card.
  const rare = round.holes.find((h) => h.score !== undefined && h.score - h.par <= -3)
  if (rare) {
    return { kind: 'milestone', text: rare.score === 1 ? 'Made a hole-in-one' : 'Made an albatross' }
  }

  let birdieOrBetter = 0
  let eagles = 0
  for (const h of round.holes) {
    const tone = scoreTone(h.score, h.par)
    if (tone === 'eagle') eagles += 1
    if (tone === 'eagle' || tone === 'birdie') birdieOrBetter += 1
  }
  if (eagles > 0) {
    return { kind: 'milestone', text: eagles === 1 ? 'Made an eagle' : `${eagles} eagles` }
  }
  if (birdieOrBetter >= 2) {
    return { kind: 'milestone', text: `${birdieOrBetter} birdies` }
  }

  return null
}

/**
 * The card prints the date in UTC, so send noon UTC on the day the golfer saw:
 * an evening round west of Greenwich would otherwise be dated the next day.
 */
function calendarDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 12)).toISOString()
}

/**
 * The snapshot the card is rendered from.
 *
 * Stats are omitted entirely rather than sent as nulls when they weren't
 * tracked — the card drops those tiles instead of printing a row of dashes.
 * Note GIR only exists when putts were entered (it's derived from them), so
 * "no putts" legitimately means "no GIR" too.
 */
export function buildShareCard(round: Round, history: Round[]): ShareCardSnapshot {
  const stats = computeRoundStats(round.holes)
  const highlight = shareHighlight(round, history)

  const snapshot: ShareCardSnapshot = {
    course: round.courseName,
    tee: `${round.teeName} tees`,
    date: calendarDate(round.date),
    pars: round.holes.map((h) => h.par),
    scores: round.holes.map((h) => h.score ?? 0),
    holeNumbers: round.holes.map((h) => h.holeNumber),
  }

  if (round.clubName && round.clubName !== round.courseName) snapshot.place = round.clubName
  if (stats.fairwayOpportunities > 0) {
    snapshot.fairways = { hit: stats.fairwaysHit, opp: stats.fairwayOpportunities }
  }
  if (stats.girKnown > 0) snapshot.gir = { hit: stats.girHit, opp: stats.girKnown }
  // The server averages the total over every hole, so a part-tracked total
  // would print a far-too-low figure.
  if (stats.puttsKnown === round.holes.length) {
    snapshot.putts = {
      total: stats.totalPutts,
      avg: (stats.totalPutts / stats.puttsKnown).toFixed(1),
    }
  }
  if (highlight) snapshot.badgeText = highlight.text

  return snapshot
}

/** Human summary for the share sheet and the link's OG title. */
export function shareTitle(round: Round): string {
  const totals = computeTotals(round.holes)
  const vsPar = totals.vsPar === 0 ? 'even' : totals.vsPar > 0 ? `+${totals.vsPar}` : `${totals.vsPar}`
  return `${totals.totalScore} at ${round.courseName} · ${vsPar}`
}

/** Label used in analytics only — never sent to the server. */
export function roundLengthLabel(round: Round): string {
  return ROUND_LENGTH_LABEL[round.roundLength]
}
