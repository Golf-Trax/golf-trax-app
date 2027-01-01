import { useEffect, useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { ensureCourseMap, getCourseMapRecord } from '@/db/courseMapsRepo'
import { getCachedCourse } from '@/db/coursesRepo'
import { mapAccess } from '@/course-maps/access'
import { areCourseMapsConfigured } from '@/course-maps/config'
import { parseCourseMap, type CourseMap, type GreenPicks } from '@/domain/courseMap'

export type CourseMapState =
  | { status: 'loading' | 'none' | 'locked'; map: null }
  | { status: 'ready'; map: CourseMap; picks?: GreenPicks }

/** A course's map from this device, fetching it in the background if we have yet to look. */
export function useCourseMap(courseId: string | undefined): CourseMapState {
  const open = areCourseMapsConfigured && !!courseId
  const locked = open && !mapAccess(courseId).allowed
  const [looked, setLooked] = useState(false)
  // `null` = read, and there is no record; `undefined` = not read yet.
  const record = useLiveQuery(
    async () => (open && !locked ? ((await getCourseMapRecord(courseId)) ?? null) : null),
    [open, locked, courseId],
  )

  useEffect(() => {
    if (!open || locked) return
    let stale = false
    setLooked(false)
    void getCachedCourse(courseId)
      .then((course) => course && ensureCourseMap(course))
      .catch(() => undefined)
      .then(() => {
        if (!stale) setLooked(true)
      })
    return () => {
      stale = true
    }
  }, [open, locked, courseId])

  const file = record?.file
  const map = useMemo(() => {
    try {
      return file ? parseCourseMap(file) : null
    } catch {
      return null // stored before files were checked right through
    }
  }, [file])

  if (locked) return { status: 'locked', map: null }
  if (map) return { status: 'ready', map, picks: record?.picks }
  if (!open || (record !== undefined && (record || looked))) return { status: 'none', map: null }
  return { status: 'loading', map: null }
}
