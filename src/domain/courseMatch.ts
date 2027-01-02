/**
 * Matching a GolfCourseAPI course to a course map by place and name. Pure.
 *
 * Showing the wrong course is worse than showing none, so anything short of one
 * clear winner is refused: sister courses ("Red" / "Black"), an executive course
 * next door, or a name that only half fits.
 */
import type { IndexRow } from './courseMap'
import { haversineMeters, type Coords } from './geo'

export type MatchResult =
  | { kind: 'match'; row: IndexRow }
  | { kind: 'none' }
  | { kind: 'ambiguous' }

const MAX_METRES = 5_000
/** Beyond this the name has to fit very well: API points can be the club's town or office. */
const NEAR_METRES = 1_500
const GOOD_NAME = 0.6
const GREAT_NAME = 0.8
/** The winner must lead the next nearby candidate by this much. */
const CLEAR_LEAD = 0.2
/** A map with no name is trusted only this close, with no other map within `ALONE_METRES`. */
const UNNAMED_METRES = 800
const ALONE_METRES = 2_000
/** At this many greens one map covers several courses of a club. */
const WHOLE_CLUB_GREENS = 27

const SAME_WORD: Record<string, string> = {
  mt: 'mount', mtn: 'mountain', st: 'saint', ft: 'fort', pt: 'point', ste: 'saint',
  n: 'north', s: 'south', e: 'east', w: 'west', cnty: 'county', co: 'county',
  i: '1', ii: '2', iii: '3', iv: '4', one: '1', two: '2', three: '3', four: '4', five: '5',
  first: '1', second: '2', third: '3', exec: 'executive', grey: 'gray', mem: 'memorial',
  natl: 'national', intl: 'international', muni: 'municipal', lk: 'lake', crk: 'creek',
}

/** Words that say "this is a golf course", not which one. */
const GENERIC = new Set(
  ('golf course courses club country cc gc gcc g c links resort spa the a an and at of in on ' +
    'municipal public private state park championship main regulation hole holes 18 inc llc no ' +
    'number lodge hotel center centre complex facility community recreation').split(' '),
)

/** Words that tell a club's courses apart. */
const SISTER = new Set(
  ('red black blue gold white green silver yellow orange purple gray north south east west old new ' +
    'upper lower inner outer executive par short 1 2 3 4 5 6 7 8 9').split(' '),
)

/** The sister words that hardly ever belong to a club's own name. */
const SEVERAL = new Set('red black white gold executive short par 1 2 3 4 5'.split(' '))

function words(name: string): string[] {
  const all = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’.]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => SAME_WORD[w] ?? w)
  const telling = all.filter((w) => !GENERIC.has(w))
  // "The Country Club" has nothing else to go on: keep every word.
  return [...new Set(telling.length ? telling : all)]
}

/** Same word, allowing a plural or one wrong letter in longer words. */
function sameWord(a: string, b: string): boolean {
  if (a === b || a + 's' === b || b + 's' === a) return true
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false
  const [s, l] = a.length <= b.length ? [a, b] : [b, a]
  let i = 0
  while (i < s.length && s[i] === l[i]) i++
  return s.slice(s.length === l.length ? i + 1 : i) === l.slice(i + 1)
}

const has = (list: string[], w: string) => list.some((x) => sameWord(x, w))

/** 0..1 overlap of two word lists (Dice). */
function overlap(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0
  return (a.filter((w) => has(b, w)).length + b.filter((w) => has(a, w)).length) / (a.length + b.length)
}

/** How well a map's name fits a club and course name; 0 when they contradict. */
export function nameFit(clubName: string, courseName: string, row: IndexRow): number {
  const club = words(clubName)
  const course = words(courseName || clubName)
  const map = words(row[1])
  if (!map.length) return 0
  const both = [...new Set([...club, ...course])]
  const courseOnly = course.filter((w) => !has(club, w))
  const mapOnly = map.filter((w) => !has(club, w))
  const wholeClub = row[4] >= WHOLE_CLUB_GREENS

  // A map named for a sister course needs that same word on our side.
  if (mapOnly.some((w) => SISTER.has(w) && !has(course, w))) return 0
  if (!wholeClub) {
    // We want one of several courses, and the map does not say which it is.
    if (courseOnly.some((w) => SISTER.has(w) && !has(map, w))) return 0
    // Both name a particular course, and they differ ("Lakes" / "Dunes").
    if (courseOnly.length && mapOnly.length && !courseOnly.some((w) => has(mapOnly, w))) return 0
  }
  return Math.max(overlap(both, map), overlap(club, map) - (courseOnly.length && !wholeClub ? 0.15 : 0), overlap(course, map))
}

/** Each name has telling words the other lacks: "Grande Dunes Members" / "Grande Dunes Resort East". */
function looksLikeNeighbour(clubName: string, courseName: string, mapName: string): boolean {
  const ours = words(`${clubName} ${courseName}`)
  const theirs = words(mapName)
  return ours.some((w) => !has(theirs, w)) && theirs.some((w) => !has(ours, w))
}

/** An unnamed map is only believable when it has most of the greens the card calls for. */
const enoughGreens = (greens: number, cardHoles: number | undefined) => greens >= 0.7 * (cardHoles || 9)

export function matchCourse(
  course: {
    clubName: string
    courseName: string
    at: Coords
    /** Greens the scorecard needs: 9 or 18. Unknown counts as 9. */
    holes?: number
  },
  rows: IndexRow[],
): MatchResult {
  const near = rows
    .map((row) => {
      const metres = haversineMeters(course.at, { lat: row[3], lng: row[2] })
      return { row, metres, fit: nameFit(course.clubName, course.courseName, row) }
    })
    .filter((c) => c.metres <= MAX_METRES)
    .sort((a, b) => b.fit - a.fit || a.metres - b.metres)
  const closest = near.reduce<(typeof near)[0] | null>((a, b) => (a && a.metres <= b.metres ? a : b), null)
  if (closest && !closest.row[1].trim()) {
    const alone = near.filter((c) => c.metres <= ALONE_METRES).length === 1
    const oneOfSeveral =
      closest.row[4] < WHOLE_CLUB_GREENS &&
      words(`${course.clubName} ${course.courseName}`).some((w) => SEVERAL.has(w))
    const namedRival = near.some((c) => c.fit >= GOOD_NAME)
    if (
      closest.metres <= UNNAMED_METRES &&
      enoughGreens(closest.row[4], course.holes) &&
      alone &&
      !oneOfSeveral &&
      !namedRival
    ) {
      return { kind: 'match', row: closest.row }
    }
  }
  const best = near[0]
  if (!best) return { kind: 'none' }
  const sure =
    best.metres <= NEAR_METRES && !looksLikeNeighbour(course.clubName, course.courseName, best.row[1])
  if (best.fit < (sure ? GOOD_NAME : GREAT_NAME)) return { kind: 'none' }
  // "Dayton Country Club" is often not "Dayton Golf Club": only trust that up close.
  const country = (n: string) => /\b(country|cc|gcc)\b/i.test(n)
  if (
    best.metres > UNNAMED_METRES &&
    country(`${course.clubName} ${course.courseName}`) !== country(best.row[1])
  ) {
    return { kind: 'none' }
  }
  const rival = near.slice(1).some((c) => c.fit > best.fit - CLEAR_LEAD)
  return rival ? { kind: 'ambiguous' } : { kind: 'match', row: best.row }
}

/** Index tiles (named by their south-west corner) that could hold a match. */
export function tilesNear(at: Coords): string[] {
  const dLat = MAX_METRES / 111_000
  const dLng = dLat / Math.cos((at.lat * Math.PI) / 180)
  const out = new Set<string>()
  for (const lat of [at.lat - dLat, at.lat + dLat]) {
    for (const lng of [at.lng - dLng, at.lng + dLng]) {
      out.add(`${Math.floor(lat)}_${Math.floor(lng)}`)
    }
  }
  return [...out]
}
