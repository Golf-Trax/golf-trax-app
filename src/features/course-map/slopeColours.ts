/** Slope bands, percent: one hue family running light to dark so it survives colour blindness. */
export const SLOPE_BANDS = [
  { upTo: 1, label: '0–1', colour: '#fff7ec' },
  { upTo: 2, label: '1–2', colour: '#fdd8a6' },
  { upTo: 3, label: '2–3', colour: '#fdb27a' },
  { upTo: 4, label: '3–4', colour: '#f0804f' },
  { upTo: 6, label: '4–6', colour: '#cf3b22' },
  { upTo: Infinity, label: '6+', colour: '#870f0f' },
] as const

export function bandOf(percent: number): (typeof SLOPE_BANDS)[number] {
  // The nudge puts an even 2% slope in one band, not a speckle of two.
  return SLOPE_BANDS.find((b) => percent + 1e-6 < b.upTo) ?? SLOPE_BANDS[SLOPE_BANDS.length - 1]
}
