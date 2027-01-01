/**
 * What the saved courses say about who has played where (PHASE2.md §11.5). A course
 * outlives the rounds played on it, so when somebody else signs in, what it says
 * about the last person is set aside in `heldFor`, for them alone.
 */
import { isDate, latestDate } from '@/domain/dates'
import { isManualCourseId } from '@/domain/manualCourse'
import { db } from './db'
import type { CachedCourse, Round } from './types'
import { hiddenRounds, shown, viewerId, viewerReady } from './visibleRounds'

/**
 * Whether a round was played on this course. Every device numbers hand-entered
 * courses from 1, so there the club has to agree as well.
 */
function playedOn(c: CachedCourse, r: Round): boolean {
  if (r.courseId !== c.id) return false
  return !isManualCourseId(c.id) || r.clubName === c.club_name
}

/** When the course was last played, going by finished rounds still here. */
const lastFinished = (rounds: Round[]) =>
  latestDate(rounds.filter((r) => r.status === 'complete' && !r.deletedAt).map((r) => r.date))

/** Whether the course's date is later than any of `rounds`, so not set by them. */
function setByOthers(c: CachedCourse, rounds: Round[]): boolean {
  return (
    isDate(c.lastPlayedDate) &&
    rounds.every((r) => isDate(r.date)) &&
    c.lastPlayedDate > (latestDate(rounds.map((r) => r.date)) ?? '')
  )
}

/** Cached courses, with only what the person using the device may know of them. */
export async function visibleCourses(): Promise<CachedCourse[]> {
  const courses = await db.courses.toArray()
  const hidden = await hiddenRounds({ deleted: true })
  if (hidden.length === 0 && !courses.some((c) => c.heldFor)) return courses
  await viewerReady()
  const viewer = await viewerId()
  const visible = await shown(await db.rounds.filter((r) => !r.deletedAt).toArray())
  return courses.flatMap((course) => {
    const { heldFor, ...c } = course
    const theirs = hidden.filter((r) => playedOn(course, r))
    const ours = visible.filter((r) => playedOn(course, r))
    const held = viewer === null ? undefined : heldFor?.[viewer]
    const known = ours.length > 0 || held !== undefined
    if (isManualCourseId(c.id) && !known && (theirs.length > 0 || heldFor)) return []
    const date =
      theirs.length > 0 && !setByOthers(course, theirs) ? lastFinished(ours) : c.lastPlayedDate
    return [{ ...c, lastPlayedDate: latestDate([date, held]) }]
  })
}

/**
 * Somebody else is using the device now: set aside what the courses say of
 * `owner`. Call before removing their rounds, in a transaction that also covers
 * `courses`. `again` if they have used the device since it was last done.
 */
export async function holdCourses(owner: string, again: boolean): Promise<void> {
  const rounds = await db.rounds.filter((r) => r.owner === owner).toArray()
  if (rounds.length === 0) return
  const visible = await shown(await db.rounds.toArray())
  for (const c of await db.courses.toArray()) {
    const theirs = rounds.filter((r) => playedOn(c, r))
    if (theirs.length === 0 || (!again && c.heldFor?.[owner] !== undefined)) continue
    const others = setByOthers(c, theirs)
    const held = latestDate([c.heldFor?.[owner], others ? lastFinished(theirs) : c.lastPlayedDate])
    await db.courses.put({
      ...c,
      heldFor: { ...c.heldFor, [owner]: held ?? '' },
      lastPlayedDate: others
        ? c.lastPlayedDate
        : lastFinished(visible.filter((r) => r.owner !== owner && playedOn(c, r))),
    })
  }
}

/** Undo {@link holdCourses}: `owner` has signed out for good, or has no account now. */
export async function releaseCourses(owner: string): Promise<void> {
  for (const c of await db.courses.toArray()) {
    if (c.heldFor?.[owner] === undefined) continue
    const { [owner]: held, ...rest } = c.heldFor
    const next: CachedCourse = { ...c, lastPlayedDate: latestDate([c.lastPlayedDate, held]) }
    if (Object.keys(rest).length > 0) next.heldFor = rest
    else delete next.heldFor
    await db.courses.put(next)
  }
}

/** The accounts something is set aside for. */
export async function courseHolders(): Promise<string[]> {
  return (await db.courses.toArray()).flatMap((c) => Object.keys(c.heldFor ?? {}))
}
