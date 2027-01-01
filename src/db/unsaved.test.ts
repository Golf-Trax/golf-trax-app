// fake-indexeddb must be installed before the Dexie singleton is imported.
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './db'
import { updateHolesInRound, updateRoundNotes } from './roundsRepo'
import { recoverUnsaved, saveHolePatch, saveNotes, stashUnsaved } from './unsaved'
import type { Round } from './types'

/**
 * The stash left by a closed page must replay what the golfer last did, and must
 * never undo something that happened to the round afterwards.
 */

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
})

let n = 0
let id = ''

const row = async () => (await db.rounds.get(id))!
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))
const never = () => new Promise(() => {}) as never

/** A page closed before the write commits: the write never happens. */
function lostHole(patch: object, before: object) {
  const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(never)
  saveHolePatch(id, { index: 0, patch }, before)
  stashUnsaved()
  spy.mockRestore()
}
function lostNotes(notes: string, before: string) {
  const spy = vi.spyOn(db.rounds, 'update').mockImplementationOnce(never)
  saveNotes(id, notes, before)
  stashUnsaved()
  spy.mockRestore()
}

beforeEach(async () => {
  store.clear()
  id = `u${++n}`
  await db.rounds.add({
    id,
    courseId: 'c1',
    courseName: 'Pine Ridge',
    clubName: 'Pine Ridge GC',
    gender: 'male',
    teeName: 'Blue',
    roundLength: 'front9',
    status: 'draft',
    date: '2026-07-01T12:00:00.000Z',
    holes: [{ holeNumber: 1, par: 4, handicap: 1, yardage: 400, score: 5, putts: 2 }],
    updatedAt: '2026-07-01T14:00:00.000Z',
    notes: 'start',
    dirty: 1,
    owner: 'local',
  } as Round)
})

describe('replaying the stash', () => {
  it('recovers a lost score and note', async () => {
    lostHole({ score: 7 }, { score: 5 })
    lostNotes('windy', 'start')
    await recoverUnsaved()
    expect((await row()).holes[0].score).toBe(7)
    expect((await row()).notes).toBe('windy')
  })

  it('recovers a cleared score and cleared putts', async () => {
    lostHole({ score: undefined }, { score: 5 })
    lostHole({ putts: undefined }, { putts: 2 })
    await recoverUnsaved()
    expect((await row()).holes[0].score).toBeUndefined()
    expect((await row()).holes[0].putts).toBeUndefined()
  })

  it('recovers when only the first of two taps had committed', async () => {
    lostHole({ score: 1 }, { score: 5 })
    lostHole({ score: 10 }, { score: 1 })
    await updateHolesInRound(id, [{ index: 0, patch: { score: 1 } }])
    await recoverUnsaved()
    expect((await row()).holes[0].score).toBe(10)
  })

  it('leaves a value that changed some other way (restore, sync)', async () => {
    lostHole({ score: 7 }, { score: 5 })
    lostNotes('old', 'start')
    await updateHolesInRound(id, [{ index: 0, patch: { score: 8 } }])
    await updateRoundNotes(id, 'newer')
    await recoverUnsaved()
    expect((await row()).holes[0].score).toBe(8)
    expect((await row()).notes).toBe('newer')
  })

  it('forgets a stashed value once a later edit of it is saved', async () => {
    lostHole({ score: 7 }, { score: 5 })
    lostNotes('old', 'start')
    // Another tab edits the same things, ending on the value it started from.
    saveHolePatch(id, { index: 0, patch: { score: 8 } }, { score: 5 })
    saveNotes(id, 'newer', 'start')
    await settle()
    saveHolePatch(id, { index: 0, patch: { score: 5 } }, { score: 8 })
    saveNotes(id, 'start', 'newer')
    await settle()
    await recoverUnsaved()
    expect((await row()).holes[0].score).toBe(5)
    expect((await row()).notes).toBe('start')
  })
})
