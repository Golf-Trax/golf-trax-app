import { useEffect, useMemo, useState } from 'react'
import { getCachedCourse } from '@/db/coursesRepo'
import type { CourseMap, GreenPicks } from '@/domain/courseMap'
import { cardHoles, numberHoles, withNumbers, type Numbering } from '@/domain/holeNumbering'

const NOTHING: Numbering = { holes: new Map(), clash: [] }
/** Answers worked out since the app opened, newest last. */
const done = new Map<string, Promise<Numbering | null>>()
const KEPT = 6

const pause = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Null when the course has no card to go by. */
async function work(courseId: string, map: CourseMap, picks: GreenPicks): Promise<Numbering | null> {
  const course = await getCachedCourse(courseId)
  const card = course && cardHoles(course)
  if (!card) return null
  const steps = numberHoles(map, card, picks)
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
    await pause() // let taps through
  }
}

function numbersFor(courseId: string, map: CourseMap, picks: GreenPicks): Promise<Numbering | null> {
  const key = JSON.stringify([courseId, map.id, map.greens.map((g) => g.id), picks])
  let job = done.get(key)
  if (!job) {
    job = work(courseId, map, picks).catch(() => NOTHING)
    done.set(key, job)
    if (done.size > KEPT) done.delete(done.keys().next().value!)
  }
  return job
}

const NO_PICKS: GreenPicks = {}

/**
 * The map with hole numbers worked out from the scorecard where none are drawn,
 * and the drawn numbers that don't fit the card. Until that is ready, only numbers
 * drawn on the map are given.
 */
export function useHoleNumbers(
  courseId: string | undefined,
  map: CourseMap,
  picks: GreenPicks = NO_PICKS,
): { map: CourseMap; clash: number[] } {
  const [answer, setAnswer] = useState<{ map: CourseMap; numbers: Numbering | null } | null>(null)

  useEffect(() => {
    if (!courseId) return
    let stale = false
    void numbersFor(courseId, map, picks).then((numbers) => {
      if (!stale) setAnswer({ map, numbers })
    })
    return () => {
      stale = true
    }
  }, [courseId, map, picks])

  return useMemo(() => {
    const ready = answer?.map === map ? answer : null
    // Without a card, numbers the pipeline was confident of from the layout still stand.
    if (ready && !ready.numbers) return { map, clash: [] }
    const numbers = ready?.numbers ?? NOTHING
    return { map: withNumbers(map, numbers), clash: numbers.clash }
  }, [answer, map])
}
