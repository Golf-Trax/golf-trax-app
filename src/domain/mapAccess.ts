/**
 * Who may open a course's map: the home course is free, every other course needs
 * a subscription. Whether the gate is on at all is decided in course-maps/access.ts.
 */
export interface MapAccessInput {
  courseId: string
  homeCourseId: string | null
  subscribed: boolean
}

export type MapAccess = { allowed: true } | { allowed: false; reason: 'needs-subscription' }

export function decideMapAccess({ courseId, homeCourseId, subscribed }: MapAccessInput): MapAccess {
  return subscribed || courseId === homeCourseId
    ? { allowed: true }
    : { allowed: false, reason: 'needs-subscription' }
}
