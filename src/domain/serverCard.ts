/** What the server last had of a round (`Round.base`), for merging pulls. */
import type { Round, ServerCard } from '@/db/types'

export function cardOf(r: Pick<Round, 'holes' | 'notes'>): ServerCard {
  const holes = r.holes.map(({ holeNumber, score, putts, fairwayHit }) => ({
    holeNumber,
    ...(score !== undefined && { score }),
    ...(putts !== undefined && { putts }),
    ...(fairwayHit !== undefined && { fairwayHit }),
  }))
  return r.notes === undefined ? { holes } : { holes, notes: r.notes }
}

/**
 * The base to store with an edit of `before`: the one it has, or, if the server
 * holds it exactly as it is, its card. Every writer that makes a clean round
 * dirty keeps this.
 */
export function baseBeforeEdit(before: Round): ServerCard | undefined {
  if (before.base) return before.base
  const clean = before.dirty === 0 && before.refused !== 1 && !before.deletedAt
  return clean && (before.version ?? 0) > 0 ? cardOf(before) : undefined
}
