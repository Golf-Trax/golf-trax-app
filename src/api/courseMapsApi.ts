/** Downloads course-map index tiles and map files from the configured static folder. */
import { courseMapsUrl } from '@/course-maps/config'
import { isUsableCourseMap, isWithheldMap, type IndexRow, type RawCourseMap } from '@/domain/courseMap'

const TIMEOUT_MS = 30_000

/** Parsed JSON, or null when the server says the file does not exist. Throws on anything else. */
async function getJson(path: string): Promise<unknown> {
  if (!courseMapsUrl) throw new Error('Course maps are not configured')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(`${courseMapsUrl}/${path}`, { signal: controller.signal })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`Course maps: HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function isIndexRow(v: unknown): v is IndexRow {
  return (
    Array.isArray(v) &&
    /^[\w-]+$/.test(String(v[0])) &&
    (v[1] === null || typeof v[1] === 'string') &&
    [v[2], v[3], v[4]].every(Number.isFinite)
  )
}

/** Rows of one index tile; null when there is no such tile (no maps in that square). */
export async function fetchIndexTile(tile: string): Promise<IndexRow[] | null> {
  const json = await getJson(`idx/${tile}.json`)
  if (json === null) return null
  if (!Array.isArray(json)) throw new Error('Course maps: bad index tile')
  return json.filter(isIndexRow).map(([id, name, ...rest]) => [id, name ?? '', ...rest])
}

export type MapFile =
  | { kind: 'ok'; file: RawCourseMap }
  /** The publisher has withdrawn it: stop showing any copy we have. */
  | { kind: 'held' }
  /** Broken, or in a format this build can't read. */
  | { kind: 'unreadable' }

export async function fetchCourseMap(id: string): Promise<MapFile> {
  const json = await getJson(`maps/${id}.json`)
  // Listed in the index but not there: a half-finished upload, so try again later.
  if (json === null) throw new Error('Course maps: missing map file')
  if (isWithheldMap(json)) return { kind: 'held' }
  return isUsableCourseMap(json) && json.id === id ? { kind: 'ok', file: json } : { kind: 'unreadable' }
}
