/**
 * Repository for downloaded course maps: finds the map for a chosen course, keeps
 * it in IndexedDB so it works on the course without signal, and remembers which
 * courses have none.
 */
import { db } from './db'
import type { CourseMapRecord } from './types'
import type { ApiCourse } from '@/api/types'
import { fetchCourseMap, fetchIndexTile } from '@/api/courseMapsApi'
import { mapAccess } from '@/course-maps/access'
import { areCourseMapsConfigured } from '@/course-maps/config'
import { courseCoords } from '@/domain/geo'
import { matchCourse, tilesNear } from '@/domain/courseMatch'

const DAY_MS = 24 * 60 * 60 * 1000
const RECHECK_MAP_MS = 30 * DAY_MS
/** Sooner for courses without one, as new maps are added. */
const RECHECK_NONE_MS = 7 * DAY_MS

export async function getCourseMapRecord(courseId: string): Promise<CourseMapRecord | undefined> {
  return db.courseMaps.get(courseId)
}

const inFlight = new Map<string, Promise<void>>()

/**
 * Make sure we hold the map for a course, downloading it if needed. Meant to be
 * called without awaiting: it never throws, and a failed download leaves any map
 * we already have in place to be tried again next time.
 */
export function ensureCourseMap(course: ApiCourse, now = Date.now()): Promise<void> {
  if (!areCourseMapsConfigured || !mapAccess(course.id).allowed) return Promise.resolve()
  const running = inFlight.get(course.id)
  if (running) return running
  const job = refresh(course, now)
    .catch(() => undefined)
    .finally(() => inFlight.delete(course.id))
  inFlight.set(course.id, job)
  return job
}

async function refresh(course: ApiCourse, now: number): Promise<void> {
  const at = courseCoords(course)
  if (!at) return // can't be placed (lean search result or hand-entered course)
  const held = await db.courseMaps.get(course.id)
  const recheckAfter = held?.file ? RECHECK_MAP_MS : RECHECK_NONE_MS
  if (held && now - Date.parse(held.checkedAt) < recheckAfter) return

  const tiles = await Promise.all(tilesNear(at).map(fetchIndexTile))
  // A square that had a map has since lost its index: a fault, not a withdrawal.
  if (held?.file && tiles.every((t) => t === null)) return

  const match = matchCourse(
    { clubName: course.club_name ?? '', courseName: course.course_name ?? '', at },
    tiles.flatMap((t) => t ?? []),
  )
  const file = match.kind === 'match' ? await fetchCourseMap(match.row[0]) : null
  const checkedAt = new Date(now).toISOString()
  await db.transaction('rw', db.courseMaps, async () => {
    const latest = await db.courseMaps.get(course.id)
    await db.courseMaps.put(
      file ? { id: course.id, file, picks: latest?.picks, checkedAt } : { id: course.id, checkedAt },
    )
  })
}

/** Remember which green the player says a hole plays to. */
export async function saveGreenPick(courseId: string, hole: number, greenId: string): Promise<void> {
  await db.transaction('rw', db.courseMaps, async () => {
    const record = await db.courseMaps.get(courseId)
    if (record) await db.courseMaps.put({ ...record, picks: { ...record.picks, [hole]: greenId } })
  })
}
