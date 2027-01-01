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

describe('bringing a note back onto unpushed edits', () => {
  it('does not mark them as a restored copy that may yield to the server', () => {
    const write = merge(round({ notes: 'n' }), round({ updatedAt: NEW, dirty: 1 }))?.write
    expect(write?.restored).toBeUndefined()
  })
})

describe('a newer backup copy that never saw the server write the device holds', () => {
  const mine = round({ version: 2, notes: 'synced from my phone' })
  const theirs = round({ version: 1, notes: 'typed on the tablet', updatedAt: NEW })

  it('is kept beside it rather than wiping its note', () => {
    expect(merge(theirs, mine)?.write).toMatchObject({ id: 'r1~1', notes: 'typed on the tablet' })
  })

  it('does not add the copy twice', () => {
    const copy = merge(theirs, mine)!.write!
    expect(merge(theirs, mine, copy)?.write).toBeNull()
  })

  it('updates in place when the notes do not conflict', () => {
    expect(merge({ ...theirs, notes: undefined }, mine)?.write).toMatchObject({
      id: 'r1',
      notes: 'synced from my phone',
    })
  })
})

describe('a newer backup copy on an older server version with different scores', () => {
  const hole = (score?: number) => ({ holeNumber: 1, par: 4, handicap: 1, yardage: 400, score })

  it('does not wipe the scores the device holds', () => {
    const mine = round({ version: 3, holes: [hole(5)] })
    const theirs = round({ version: 2, holes: [hole()], notes: 'n', updatedAt: NEW })
    expect(merge(theirs, mine)?.write).toMatchObject({ id: 'r1~1' })
  })
})

describe('restore meeting edits the server does not have', () => {
  const hole = (score?: number) => ({ holeNumber: 1, par: 4, handicap: 1, yardage: 400, score })

  it('does not overwrite an unpushed edit to a synced round', () => {
    const mine = round({ version: 1, dirty: 1, holes: [hole(5)] })
    const theirs = round({ version: 2, holes: [hole(6)], updatedAt: NEW })
    expect(merge(theirs, mine)?.write).toMatchObject({ id: 'r1~1' })
  })

  it('does not overwrite a kept copy when bringing back the deleted round', () => {
    const gone = round({ deletedAt: OLD })
    const kept = round({ id: 'r1~1', holes: [hole(5)] })
    const backup = round({ holes: [hole(6)], updatedAt: NEW })
    expect(merge(backup, gone, kept)?.write).toMatchObject({ id: 'r1~2' })
  })
})

describe('a backup round with an enormous copy number', () => {
  it('is restored without counting up to it', () => {
    let lookups = 0
    const incoming = {
      id: 'r~1000000000',
      status: 'complete',
      holes: [],
      updatedAt: NEW,
    } as unknown as Round
    const merge = mergeRound(incoming, () => (++lookups > 1000 ? expect.fail('too many') : undefined), NEW)
    expect(merge?.outcome).toBe('added')
  })
})

describe('a restore onto a copy number too large to count past', () => {
  it('finishes, keeping both notes under different ids', () => {
    const base = {
      id: 'round~9007199254740992',
      status: 'complete',
      holes: [],
      version: undefined,
    } as unknown as Round
    const local = { ...base, notes: 'mine', updatedAt: '2026-07-01T00:00:00.000Z' }
    const incoming = { ...base, notes: 'theirs', updatedAt: NEW }
    let lookups = 0
    const merge = mergeRound(
      incoming,
      (id) => {
        if (++lookups > 500) throw new Error('restore is looping')
        return id === local.id ? local : undefined
      },
      NEW,
    )
    expect(merge?.outcome).toBe('added')
    expect(merge?.write?.notes).toBe('theirs')
    expect(merge?.write?.id).not.toBe(local.id)
  })
})
