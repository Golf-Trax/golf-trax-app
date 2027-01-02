import { expect, it } from 'vitest'
import { mapAccess } from '@/course-maps/access'
import { decideMapAccess } from './mapAccess'

it('gives the home course free and the rest to subscribers', () => {
  const ask = (homeCourseId: string | null, subscribed: boolean) =>
    decideMapAccess({ courseId: 'a', homeCourseId, subscribed }).allowed
  expect(ask('a', false)).toBe(true)
  expect(ask('b', false)).toBe(false)
  expect(ask(null, false)).toBe(false)
  expect(ask('b', true)).toBe(true)
})

it('allows everything while the gate is off', () => {
  expect(mapAccess('anything')).toEqual({ allowed: true })
})
