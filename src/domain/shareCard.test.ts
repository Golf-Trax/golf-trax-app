import { describe, it, expect } from 'vitest'
import { isShareable, shareHighlight, buildShareCard, shareTitle } from './shareCard'
import type { HoleEntry, Round, RoundLength } from '@/db/types'

/**
 * This file is the shared specification for the share card. `api/src/share-card.js`
 * is a JS port of `shareCard.ts`, and `api/test/share-card.test.js` mirrors these
 * cases as a parity guard. The two run in different runners (Vitest vs
 * `node --test`), so a failure in one will NOT surface from the other's command
 * — change a rule here and you must change it there too.
 */

/** Build holes from parallel par/score arrays; `startHole` sets absolute numbering. */
function holes(
  pars: number[],
  scores: (number | undefined)[],
  opts: { putts?: (number | undefined)[]; fairways?: (boolean | undefined)[]; startHole?: number } = {},
): HoleEntry[] {
  return pars.map((par, i) => {
    const score = scores[i]
    const putts = opts.putts?.[i]
    const h: HoleEntry = {
      holeNumber: (opts.startHole ?? 1) + i,
      par,
      handicap: i + 1,
      yardage: 350,
    }
    if (score !== undefined) h.score = score
    if (putts !== undefined) h.putts = putts
    if (opts.fairways?.[i] !== undefined) h.fairwayHit = opts.fairways[i]
    // GIR is derived, never set directly (see deriveGir).
    if (score !== undefined && putts !== undefined) h.gir = score - putts <= par - 2
    return h
  })
}

function round(over: Partial<Round> & { holes: HoleEntry[] }): Round {
  return {
    id: over.id ?? 'r1',
    courseId: 'c1',
    courseName: 'Pine Ridge Golf Club',
    clubName: 'Pine Ridge Golf Club',
    gender: 'male',
    teeName: 'White',
    roundLength: (over.roundLength ?? '18') as RoundLength,
    status: 'complete',
    date: '2026-08-15T12:00:00.000Z',
    updatedAt: '2026-08-15T12:00:00.000Z',
    ...over,
  }
}

const PAR72 = [4, 5, 3, 4, 4, 3, 5, 4, 4, 4, 3, 5, 4, 4, 3, 4, 5, 4]
/** 82 (+10): two birdies, one double. The sample round from the design docs. */
const SCORES_82 = [5, 6, 3, 4, 5, 4, 6, 5, 4, 4, 2, 6, 5, 4, 4, 6, 4, 5]
/** A flat +18 round with no birdies — nothing to brag about. */
const SCORES_90 = PAR72.map((p) => p + 1)

describe('isShareable', () => {
  it('accepts a complete, fully-scored round', () => {
    expect(isShareable(round({ holes: holes(PAR72, SCORES_82) }))).toBe(true)
  })

  it('rejects a draft even when every hole is scored', () => {
    expect(isShareable(round({ status: 'draft', holes: holes(PAR72, SCORES_82) }))).toBe(false)
  })

  it('rejects a finalized round with unscored holes', () => {
    // Saving a partial round is supported by the app, but the card has no room
    // to caveat a half-played round.
    const partial = [...SCORES_82.slice(0, 12), ...Array(6).fill(undefined)]
    expect(isShareable(round({ holes: holes(PAR72, partial) }))).toBe(false)
  })
})

describe('shareHighlight', () => {
  it("calls a user's first completed round a milestone", () => {
    const r = round({ holes: holes(PAR72, SCORES_82) })
    // Nothing to compare against — without this case the very first card, the
    // one most likely to be shared, would be the only one with no badge.
    expect(shareHighlight(r, [r])).toEqual({ kind: 'milestone', text: 'First round tracked' })
  })

  it('reports a personal best when the round beats every prior round', () => {
    const best = round({ id: 'best', holes: holes(PAR72, SCORES_82) })
    const worse = [1, 2, 3].map((n) => round({ id: `w${n}`, holes: holes(PAR72, SCORES_90) }))
    expect(shareHighlight(best, [best, ...worse])?.kind).toBe('personal-best')
  })

  it('reports beating the rolling average when it is not a personal best', () => {
    // One better round exists (so not a PB), and several much worse ones drag
    // the average up, so this round still beats it.
    const better = round({ id: 'better', holes: holes(PAR72, PAR72.map((p) => p)) })
    const worse = [1, 2, 3, 4].map((n) => round({ id: `w${n}`, holes: holes(PAR72, SCORES_90) }))
    const current = round({ id: 'cur', holes: holes(PAR72, SCORES_82) })
    const h = shareHighlight(current, [current, better, ...worse])
    expect(h?.kind).toBe('beat-average')
    expect(h?.text).toMatch(/better than your \d+-round average/)
  })

  it('excludes the round itself from the baseline it is measured against', () => {
    // A great round that included itself in the average would drag the average
    // toward its own score and undersell the improvement.
    const current = round({ id: 'cur', holes: holes(PAR72, SCORES_82) })
    const others = [1, 2, 3].map((n) => round({ id: `w${n}`, holes: holes(PAR72, SCORES_90) }))
    const withSelf = shareHighlight(current, [current, ...others])
    const withoutSelf = shareHighlight(current, [current, ...others])
    expect(withSelf).toEqual(withoutSelf)
    expect(withSelf?.kind).toBe('personal-best')
  })

  it('falls back to an eagle milestone', () => {
    // Same score as the others so it is neither a PB nor beats the average,
    // but it contains an eagle.
    const eagleScores = [...SCORES_90]
    eagleScores[6] = PAR72[6] - 2
    const current = round({ id: 'cur', holes: holes(PAR72, eagleScores) })
    const others = [1, 2, 3].map((n) =>
      round({ id: `w${n}`, holes: holes(PAR72, PAR72.map((p) => p - 1)) }),
    )
    expect(shareHighlight(current, [current, ...others])).toEqual({
      kind: 'milestone',
      text: 'Made an eagle',
    })
  })

  it('returns null for an unremarkable round', () => {
    // Identical to the rounds around it: no PB, no improvement, no birdies.
    const current = round({ id: 'cur', holes: holes(PAR72, SCORES_90) })
    const others = [1, 2, 3].map((n) =>
      round({ id: `w${n}`, holes: holes(PAR72, PAR72.map((p) => p - 1)) }),
    )
    expect(shareHighlight(current, [current, ...others])).toBeNull()
  })

  it('returns null for a round that cannot be shared at all', () => {
    const draft = round({ status: 'draft', holes: holes(PAR72, SCORES_82) })
    expect(shareHighlight(draft, [draft])).toBeNull()
  })
})

describe('buildShareCard', () => {
  const putts = Array(18).fill(2)
  const fairways = PAR72.map((p) => (p >= 4 ? true : undefined))

  it('snapshots pars, scores and absolute hole numbers', () => {
    const r = round({ holes: holes(PAR72, SCORES_82) })
    const card = buildShareCard(r, [r])
    expect(card.pars).toEqual(PAR72)
    expect(card.scores).toEqual(SCORES_82)
    expect(card.holeNumbers[0]).toBe(1)
    expect(card.course).toBe('Pine Ridge Golf Club')
    expect(card.tee).toBe('White tees')
  })

  it('keeps absolute hole numbers for a back-9 round', () => {
    const backPars = PAR72.slice(9)
    const r = round({
      roundLength: 'back9',
      holes: holes(backPars, backPars.map((p) => p + 1), { startHole: 10 }),
    })
    expect(buildShareCard(r, [r]).holeNumbers).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18])
  })

  it('includes stats that were tracked', () => {
    const r = round({ holes: holes(PAR72, SCORES_82, { putts, fairways }) })
    const card = buildShareCard(r, [r])
    expect(card.putts).toEqual({ total: 36, avg: '2.0' })
    expect(card.fairways?.opp).toBe(14) // 18 holes minus 4 par 3s
    expect(card.gir?.opp).toBe(18)
  })

  it('omits stats that were not tracked rather than sending nulls', () => {
    // No putts entered means no GIR either — it is derived from putts.
    const r = round({ holes: holes(PAR72, SCORES_82) })
    const card = buildShareCard(r, [r])
    expect(card.putts).toBeUndefined()
    expect(card.gir).toBeUndefined()
    expect(card.fairways).toBeUndefined()
  })

  it('carries the highlight through as the badge', () => {
    const r = round({ holes: holes(PAR72, SCORES_82) })
    expect(buildShareCard(r, [r]).badgeText).toBe('First round tracked')
  })

  it('omits the badge when there is nothing to brag about', () => {
    const current = round({ id: 'cur', holes: holes(PAR72, SCORES_90) })
    const others = [1, 2, 3].map((n) =>
      round({ id: `w${n}`, holes: holes(PAR72, PAR72.map((p) => p - 1)) }),
    )
    expect(buildShareCard(current, [current, ...others]).badgeText).toBeUndefined()
  })

  it('sends an ISO date, not a formatted string', () => {
    // The server formats for display; a client-supplied display string would be
    // unvalidatable free text on an anonymous endpoint.
    const r = round({ holes: holes(PAR72, SCORES_82) })
    expect(buildShareCard(r, [r]).date).toBe('2026-08-15T12:00:00.000Z')
  })

  it('carries nothing identifying', () => {
    const r = round({ holes: holes(PAR72, SCORES_82), owner: 'auth0|abc123' })
    const card = buildShareCard(r, [r])
    const serialized = JSON.stringify(card)
    expect(serialized).not.toContain('auth0')
    expect(serialized).not.toContain(r.id)
    expect(serialized).not.toContain(r.courseId)
  })
})

describe('shareTitle', () => {
  it('summarizes score and vs-par', () => {
    expect(shareTitle(round({ holes: holes(PAR72, SCORES_82) }))).toBe(
      '82 at Pine Ridge Golf Club · +10',
    )
  })

  it('says "even" at par', () => {
    expect(shareTitle(round({ holes: holes(PAR72, PAR72) }))).toBe(
      '72 at Pine Ridge Golf Club · even',
    )
  })
})

describe('truthful history', () => {
  const day = (n: number) => `2026-08-${String(n).padStart(2, '0')}T12:00:00.000Z`
  const full = (id: string, n: number, scores: (number | undefined)[], over: Partial<Round> = {}) =>
    round({ id, date: day(n), holes: holes(PAR72, scores), ...over })
  /** A 9-hole round, `over` strokes over par on each of the first `n` holes. */
  const nine = (id: string, n: number, strokes: number) =>
    round({
      id,
      date: day(n),
      roundLength: 'front9',
      holes: holes(
        PAR72.slice(0, 9),
        PAR72.slice(0, 9).map((p, i) => p + (i < strokes ? 1 : 0)),
      ),
    })
  const EVEN = PAR72
  const text = (r: Round, history: Round[]) => shareHighlight(r, history)?.text ?? null

  it('does not claim "first" when earlier rounds exist, even only partial ones', () => {
    const partial = [...SCORES_90.slice(0, 12), ...Array(6).fill(undefined)]
    const cur = full('cur', 10, SCORES_90)
    expect(text(cur, [cur, full('p', 1, partial)])).toBeNull()
  })

  it('still calls the earliest round the first when shared after later ones', () => {
    const cur = full('cur', 1, SCORES_90)
    expect(text(cur, [full('later', 2, EVEN), cur])).toBe('First round tracked')
  })

  it('ignores drafts and deleted rounds', () => {
    const cur = full('cur', 10, SCORES_90)
    const draft = full('d', 1, EVEN, { status: 'draft' })
    const deleted = full('x', 2, EVEN, { deletedAt: day(3) })
    expect(text(cur, [cur, draft, deleted])).toBe('First round tracked')
  })

  it('does not say "best round yet" once a later round has beaten it', () => {
    const cur = full('cur', 5, SCORES_82)
    const history = [full('later', 9, EVEN), cur, full('old', 1, SCORES_90)]
    expect(shareHighlight(cur, history)?.kind).not.toBe('personal-best')
  })

  it('does not call the earliest of a length "best" just for beating later ones', () => {
    const cur = full('cur', 1, SCORES_82)
    expect(text(cur, [full('later', 9, SCORES_90), cur])).toBe('First round tracked')
  })

  it('compares 9-hole rounds only with 9-hole rounds, and says so', () => {
    // +2 over nine would "beat" +5 over eighteen if doubled-up scores were mixed.
    const cur = nine('cur', 10, 2)
    const history = [cur, full('long', 2, EVEN), nine('n1', 1, 5)]
    expect(text(cur, history)).toBe('Your best 9-hole round yet')
    expect(text(nine('only', 10, 2), [full('long', 2, SCORES_90)])).toBeNull()
  })

  it('averages only rounds played before this one, in real strokes, rounded down', () => {
    const cur = nine('cur', 10, 3)
    // Before: +4 and +5 (avg 4.5, so 1.5 better). The later +9s must not count.
    const history = [nine('l1', 20, 9), nine('l2', 21, 9), cur, nine('a', 2, 4), nine('b', 1, 5)]
    history.push(nine('best', 22, 0))
    expect(text(cur, history)).toBe('1 better than your previous 2-round average')
  })

  it('sends putts only when every hole has them', () => {
    // The server re-derives the average over all holes.
    const putts = [2, 2, 2, ...Array(15).fill(undefined)]
    const r = round({ holes: holes(PAR72, SCORES_82, { putts }) })
    expect(buildShareCard(r, [r]).putts).toBeUndefined()
  })
})

describe('shareHighlight with copies and rare holes', () => {
  const day = (d: string) => `2026-${d}T12:00:00.000Z`

  it('does not average a round against copies of itself or count a round twice', () => {
    const earlier = round({ id: 'a', date: day('07-01'), holes: holes(PAR72, SCORES_90) })
    const current = round({ id: 'b~1', holes: holes(PAR72, SCORES_82) })
    const history = [earlier, { ...earlier, id: 'a~1' }, { ...current, id: 'b' }, current]
    // One earlier round: a best, but no average to speak of.
    expect(shareHighlight(current, history)?.kind).toBe('personal-best')
    const worse = round({ id: 'c', date: day('06-01'), holes: holes(PAR72, PAR72) })
    expect(shareHighlight(current, [...history, worse])?.text).not.toMatch(/3-round|4-round/)
  })

  it('still calls a first round first when a copy of it exists', () => {
    const current = round({ id: 'a', holes: holes(PAR72, SCORES_90) })
    expect(shareHighlight(current, [{ ...current, id: 'a~1' }])?.text).toBe('First round tracked')
  })

  it.each([
    [1, 2, 'Made an albatross'],
    [0, 1, 'Made a hole-in-one'],
  ])('does not call three under an eagle (hole %i, score %i)', (hole, score, text) => {
    const scores = [...SCORES_90]
    scores[hole] = score
    const current = round({ id: 'cur', holes: holes(PAR72, scores) })
    const best = round({ id: 'old', date: day('01-01'), holes: holes(PAR72, PAR72) })
    expect(shareHighlight(current, [best])?.text).toBe(text)
  })
})
