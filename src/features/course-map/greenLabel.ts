import type { CourseMap, MapGreen } from '@/domain/courseMap'

/** A, B … Z, AA, AB …: letters, so an unplaced green is never taken for a hole number. */
export function greenLetter(green: MapGreen): string {
  const i = green.index
  return (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + (i % 26))
}

/** "Hole 7", "Hole 7 · Blue" where there are several loops, or "Green C" when the hole is unknown. */
export function greenLabel(map: CourseMap, green: MapGreen): string {
  const severalLoops = new Set(map.holes.map((h) => h.loop)).size > 1
  const names = map.holes
    .filter((h) => h.green === green.index && h.number !== null)
    .map((h) => `Hole ${h.number}${severalLoops && h.loop ? ` · ${h.loop}` : ''}`)
  return names.length ? names.join(' / ') : `Green ${greenLetter(green)}`
}
