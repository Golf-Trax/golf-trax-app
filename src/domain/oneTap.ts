/** What the one-tap grid offers (docs/MOBILE.md §7). Pure. */
import { fairwayApplies } from './round'

export type ScoreWindow = 'usual' | 'lower' | 'higher'
export type PuttWindow = 'usual' | 'unusual'

export interface TapCell {
  score: number
  putts: number
  /** Undefined on a par 3, where a fairway means nothing. */
  fairwayHit?: boolean
  /** Spoken name; also what the cell records, in full. */
  label: string
}

export interface TapRow {
  score: number
  name: string
  cells: TapCell[]
}

const NAMES: Record<number, string> = {
  [-3]: 'Albatross',
  [-2]: 'Eagle',
  [-1]: 'Birdie',
  0: 'Par',
  1: 'Bogey',
  2: 'Double',
  3: 'Triple',
}

export function scoreName(score: number, par: number): string {
  if (score === 1) return 'Ace'
  return NAMES[score - par] ?? `+${score - par}`
}

/**
 * The usual rows run to par+5: a newer player has several holes past triple bogey in
 * a bad round, and a switch on each would take the round over its 25 taps.
 */
export function scoresIn(window: ScoreWindow, par: number): number[] {
  const [from, to] =
    window === 'usual' ? [par - 1, par + 5] : window === 'lower' ? [1, par - 2] : [par + 6, par + 11]
  return Array.from({ length: to - from + 1 }, (_, i) => from + i)
}

export const PUTTS: Record<PuttWindow, number[]> = { usual: [1, 2, 3], unusual: [0, 4, 5] }

/** A hole can't be finished in fewer strokes than putts plus the one to reach the green. */
export function possible(score: number, putts: number): boolean {
  return putts < score
}

export function cellLabel(score: number, putts: number, fairwayHit?: boolean): string {
  const fairway = fairwayHit === undefined ? '' : fairwayHit ? ', fairway hit' : ', fairway missed'
  return `${score}, ${putts} ${putts === 1 ? 'putt' : 'putts'}${fairway}`
}

export function tapRows(par: number, scores: ScoreWindow, putts: PuttWindow): TapRow[] {
  const sides = fairwayApplies(par) ? [true, false] : [undefined]
  return scoresIn(scores, par).map((score) => ({
    score,
    name: scoreName(score, par),
    cells: sides.flatMap((fairwayHit) =>
      PUTTS[putts].map((p) => ({
        score,
        putts: p,
        fairwayHit,
        label: cellLabel(score, p, fairwayHit),
      })),
    ),
  }))
}
