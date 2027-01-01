import { describe, expect, it } from 'vitest'
import type { CachedCourse, Round } from '@/db/types'
import { mergeCourse, mergeProfile, mergeRound, restoredId } from './restore'

const OLD = '2026-07-01T00:00:00.000Z'
const NEW = '2026-07-05T00:00:00.000Z'
const round = (o: Partial<Round> = {}) =>
  ({ id: 'r1', status: 'complete', updatedAt: OLD, holes: [], ...o }) as Round
const merge = (incoming: Round, ...rows: Round[]) =>
  mergeRound(incoming, (id) => rows.find((r) => r.id === id), NEW)

describe('mergeRound', () => {
  it('adds a missing round as dirty', () => {
    expect(merge(round())?.write).toMatchObject({ id: 'r1', dirty: 1, restored: 1 })
  })

  it('ignores a tombstone in the backup', () => {
    expect(merge(round({ deletedAt: NEW }))).toBeNull()
  })

  it('leaves an identical round alone', () => {
    expect(merge(round(), round())).toEqual({ outcome: 'unchanged', write: null })
  })

  it('brings back a note the newer device copy lost', () => {
    const write = merge(round({ notes: 'n' }), round({ updatedAt: NEW }))?.write
    expect(write).toMatchObject({ notes: 'n', dirty: 1 })
  })

  it('does not bring back a note the golfer cleared', () => {
    expect(merge(round({ notes: 'n' }), round({ updatedAt: NEW, notes: '' }))?.write).toBeNull()
  })

  it('restores a deleted round with the newer content of the deleted row', () => {
    const row = round({ updatedAt: NEW, deletedAt: NEW, notes: 'later', version: 2 })
    const write = merge(round({ notes: 'earlier' }), row)?.write
    expect(write).toMatchObject({ id: 'r1~1', notes: 'later' })
    expect(write?.deletedAt).toBeUndefined()
  })

  it('numbers successive copies', () => {
    expect(restoredId(restoredId('r1'))).toBe('r1~2')
  })
})

describe('mergeCourse / mergeProfile', () => {
  const course = (o: Partial<CachedCourse>) =>
    ({ id: 'abc', club_name: 'Club', cachedAt: OLD, ...o }) as CachedCourse

  it('does not let a lean search result replace a full record', () => {
    const full = course({ hydrated: true })
    expect(mergeCourse(full, course({ cachedAt: NEW }))).toBeNull()
  })

  it('never overwrites a different manual course sharing an id', () => {
    const local = course({ id: 'manual-1', club_name: 'Mine' })
    expect(mergeCourse(local, course({ id: 'manual-1', cachedAt: NEW }))).toBeNull()
  })

  it('treats a profile without updatedAt as never edited', () => {
    const local = { id: 'profile' as const, name: 'a' }
    expect(mergeProfile(local, { id: 'profile', name: 'b' })).toBeNull()
    expect(mergeProfile(local, { id: 'profile', name: 'b', updatedAt: OLD })?.name).toBe('b')
  })
})
