import { decideMapAccess, type MapAccess } from '@/domain/mapAccess'

/** Off until a payment provider exists: everyone may open every map. */
const GATE_ENABLED: boolean = false

/** The one place the app asks whether this player may use a course's map. */
export function mapAccess(courseId: string): MapAccess {
  if (!GATE_ENABLED) return { allowed: true }
  // TODO before turning the gate on: read the saved home course and subscription.
  return decideMapAccess({ courseId, homeCourseId: null, subscribed: false })
}
