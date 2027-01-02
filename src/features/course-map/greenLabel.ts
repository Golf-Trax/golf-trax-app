import type { CourseMap, MapGreen, MapHole } from '@/domain/courseMap'

/** A, B … Z, AA, AB …: letters, so an unplaced green is never taken for a hole number. */
export function greenLetter(green: MapGreen): string {
  const i = green.index
  return (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + (i % 26))
}

/** The holes a green serves, as drawn; only without those, as worked out. */
export function holesOn(map: CourseMap, green: MapGreen): MapHole[] {
  const numbered = map.holes.filter((h) => h.green === green.index && h.number !== null)
  const drawn = numbered.filter((h) => !h.worked)
  return (drawn.length ? drawn : numbered).sort((a, b) => a.number! - b.number!)
}

/** Marks a number we worked out; screens using it explain it with {@link WORKED_NOTE}. */
export const WORKED_MARK = '*'
export const WORKED_NOTE =
  '* We worked out this number from the layout and the scorecard; it isn’t marked on the map.'

/** Whether any label carries the mark, so the note belongs beside it. */
export const showsWorked = (map: CourseMap) => map.greens.some((g) => holesOn(map, g).some((h) => h.worked))

/** "7", or "7*" when the number is worked out. */
export const holeNumberText = (h: MapHole) => `${h.number}${h.worked ? WORKED_MARK : ''}`

/** "Hole 7", "Hole 7 · Blue" where there are several loops, or "Green C" when the hole is unknown. */
export function greenLabel(map: CourseMap, green: MapGreen): string {
  const severalLoops = new Set(map.holes.filter((h) => !h.worked).map((h) => h.loop)).size > 1
  const names = holesOn(map, green).map(
    (h) => `Hole ${holeNumberText(h)}${severalLoops && h.loop ? ` · ${h.loop}` : ''}`,
  )
  return names.length ? names.join(' / ') : `Green ${greenLetter(green)}`
}

/** The slope figures in words, for people who can't see the picture. */
export const describeSlopes = (green: MapGreen) =>
  `typical slope ${green.typicalSlope.toFixed(1)}%, steepest tenth over ${green.steepSlope.toFixed(1)}%`
