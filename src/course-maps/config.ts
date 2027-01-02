/**
 * Course maps are build-time gated like sync and analytics: with
 * `VITE_COURSE_MAPS_URL` unset nothing is fetched and no map screen appears.
 * The value is the public folder holding `idx/` and `maps/` (docs/COURSE-MAPS.md):
 * an https URL, or a path on the app's own origin.
 */
export function readCourseMapsUrl(): string | null {
  const url = (import.meta.env.VITE_COURSE_MAPS_URL ?? '').trim().replace(/\/+$/, '')
  return /^(https?:\/\/|\/(?!\/))/.test(url) ? url : null
}

export const courseMapsUrl = readCourseMapsUrl()

export const areCourseMapsConfigured = courseMapsUrl !== null
