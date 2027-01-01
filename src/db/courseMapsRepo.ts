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
import { cardGreens } from '@/domain/course'
import type { GreenPicks } from '@/domain/courseMap'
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
  const match = matchCourse(
    {
      clubName: course.club_name ?? '',
      courseName: course.course_name ?? '',
      at,
      holes: cardGreens(course),
    },
    tiles.flatMap((t) => t ?? []),
  )
  // A missing or changed index is no reason to lose a map the player relies on:
  // ask about that map itself.
  const ours = held?.file?.id
  const id = match.kind === 'match' ? match.row[0] : ours
  const found = id ? await fetchCourseMap(id) : null
  const checkedAt = new Date(now).toISOString()
  await db.transaction('rw', db.courseMaps, async () => {
    const latest = await db.courseMaps.get(course.id)
    const withdrawn = found?.kind === 'held' && id === ours
    const file = found?.kind === 'ok' ? found.file : withdrawn ? undefined : latest?.file
    const record: CourseMapRecord = { ...latest, id: course.id, checkedAt }
    if (file) record.file = file
    else delete record.file
    await db.courseMaps.put(record)
  })
}

/** Rounds whose own green choices are remembered, per course. */
const ROUNDS_KEPT = 5

/**
 * Remember which green the player says a hole plays to. With a `roundId` it holds
 * for that round only: at a club with several courses the next round may differ.
 */
export async function saveGreenPick(
  courseId: string,
  hole: number,
  greenId: string,
  roundId?: string,
): Promise<void> {
  await db.transaction('rw', db.courseMaps, async () => {
    const record = await db.courseMaps.get(courseId)
    if (!record) return
    if (roundId === undefined) {
      await db.courseMaps.put({ ...record, picks: { ...record.picks, [hole]: greenId } })
      return
    }
    const { [roundId]: mine, ...others } = record.roundPicks ?? {}
    const recent = Object.entries(others).slice(-(ROUNDS_KEPT - 1))
    await db.courseMaps.put({
      ...record,
      roundPicks: { ...Object.fromEntries(recent), [roundId]: { ...mine, [hole]: greenId } },
    })
  })
}

/** The player's green choices that apply to a round, its own first. */
export function picksFor(record: CourseMapRecord, roundId?: string): GreenPicks {
  return { ...record.picks, ...(roundId === undefined ? undefined : record.roundPicks?.[roundId]) }
}
