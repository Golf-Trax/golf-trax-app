import { expect, it } from 'vitest'
import { importMessage } from './importMessage'

const result = (rounds: number, courses = 0, keptRounds = 0, keptCourses = 0) => ({
  rounds,
  courses,
  profile: false,
  keptRounds,
  keptCourses,
})

it('reads as before when nothing was held back', () => {
  expect(importMessage(result(1), 0)).toBe('Restored 1 round.')
  expect(importMessage(result(2, 3), 1)).toBe(
    'Restored 2 rounds and 3 courses. (1 unreadable record(s) skipped)',
  )
})

it('says what was not restored and why, naming nobody', () => {
  expect(importMessage(result(0, 0, 1), 0)).toBe(
    'Restored 0 rounds. 1 round wasn’t restored, because this device is keeping it for another account.',
  )
  expect(importMessage(result(0, 0, 2, 1), 0)).toBe(
    'Restored 0 rounds. 2 rounds and 1 course weren’t restored, because this device is keeping them for another account.',
  )
})
