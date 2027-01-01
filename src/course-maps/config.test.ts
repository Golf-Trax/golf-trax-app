import { afterEach, describe, expect, it, vi } from 'vitest'
import { readCourseMapsUrl } from './config'

describe('readCourseMapsUrl', () => {
  afterEach(() => vi.unstubAllEnvs())
  it.each([
    ['', null],
    ['   ', null],
    ['https://maps.example.com/v1/', 'https://maps.example.com/v1'],
    ['/course-maps', '/course-maps'],
    ['//evil.example', null],
    ['javascript:alert(1)', null],
  ])('reads %j as %j', (value, expected) => {
    vi.stubEnv('VITE_COURSE_MAPS_URL', value)
    expect(readCourseMapsUrl()).toBe(expected)
  })
  it('is off when unset', () => {
    vi.stubEnv('VITE_COURSE_MAPS_URL', undefined)
    expect(readCourseMapsUrl()).toBeNull()
  })
})
