/** What the in-round map panel says about one hole. Pure, so the wording's rules can be tested. */
import type { HoleEntry } from '@/db/types'
import {
  allTeeYards,
  disagreesWithCard,
  greenYards,
  teeForCard,
  toLocal,
  toYards,
  type CourseMap,
  type FoundHole,
  type GreenYards,
} from '@/domain/courseMap'
import type { LivePosition } from '@/hooks/followPosition'
import type { LivePositionStatus } from '@/hooks/useLivePosition'

/** Further than this from the green, the player is not on this hole. */
const ON_HOLE_YARDS = 700
/** A fix looser than this (metres) is no better than the yardage from the tee. */
export const USABLE_ACCURACY_M = 25

export const isUsableFix = (p: Pick<LivePosition, 'accuracy'>) => p.accuracy <= USABLE_ACCURACY_M

export interface Reading {
  from: 'player' | 'green' | 'tee' | 'nowhere'
  yards: GreenYards | null
  /** The map and the scorecard disagree about how long this hole is. */
  cardDoubt: boolean
  /** The card gives no yardage, so the tee is simply the longest. */
  longestTee?: boolean
}

/** Yards from the player when they are on the hole, else from the tee they chose. */
export function readHole(
  map: CourseMap,
  { green, hole: mapped }: FoundHole,
  hole: Pick<HoleEntry, 'yardage'>,
  position: LivePosition | null,
): Reading {
  const tee = mapped && teeForCard(map, mapped, hole.yardage)
  // Any of the hole's tees may be the card's; only when none fits is the green in doubt.
  const cardDoubt =
    !!mapped &&
    allTeeYards(map, mapped).length > 0 &&
    allTeeYards(map, mapped).every((t) => disagreesWithCard(t.middle, hole.yardage))
  if (position && isUsableFix(position)) {
    const here = toLocal(map, position.lat, position.lng)
    const away = toYards(map, Math.hypot(here.x - green.centre.x, here.y - green.centre.y))
    if (away <= ON_HOLE_YARDS) {
      const yards = greenYards(map, green, here)
      return { from: yards ? 'player' : 'green', yards, cardDoubt }
    }
  }
  return tee
    ? { from: 'tee', yards: tee, cardDoubt, longestTee: !(hole.yardage > 0) }
    : { from: 'nowhere', yards: null, cardDoubt }
}

/** One line on where the yardages are measured from. */
export function describeSource(
  reading: Reading | null,
  status: LivePositionStatus,
  position: LivePosition | null,
): string {
  if (reading?.from === 'player' || reading?.from === 'green') {
    return `From where you are, give or take ${Math.max(1, Math.round((position?.accuracy ?? 0) / 0.9144))} yd`
  }
  const why =
    status === 'waiting'
      ? ' Finding you…'
      : status === 'denied'
        ? ' Location is blocked in your browser settings.'
        : status === 'on'
          ? position && !isUsableFix(position)
            ? ' Finding a better fix…'
            : ' You’re not on this hole.'
          : ''
  if (reading?.from === 'tee') {
    return `${reading.longestTee ? 'From the longest tee; the card has no yardage.' : 'From the tee.'}${why}`
  }
  return `Yardages need your location.${why}`
}

/** What to warn about before the player trusts this green, if anything. */
export function describeDoubt(
  reading: Reading | null,
  by: FoundHole['by'],
  cardYards: number,
  numbersClash: boolean,
): string | null {
  if (reading?.cardDoubt) return `The card says ${cardYards} yards, so check this is the right green.`
  if (numbersClash && by === 'map') {
    return 'The hole numbers on this map don’t fit your scorecard, so check this is the right green.'
  }
  if (by === 'worked') {
    return 'We worked out this hole’s number; it isn’t marked on the map. Check it’s the right green.'
  }
  return null
}
