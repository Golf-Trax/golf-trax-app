// fake-indexeddb must be installed before the Dexie singleton is imported.
import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './db'
import { updateHolesInRound, updateRoundNotes } from './roundsRepo'
import { recoverUnsaved, saveHolePatch, saveNotes, saveRoundFinal, stashUnsaved } from './unsaved'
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

/** A page closed before the write commits: its transaction never happens. */
function lostHole(patch: object, before: object) {
  const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(never)
  saveHolePatch(id, { index: 0, patch }, before)
  stashUnsaved()
  spy.mockRestore()
}
function lostNotes(notes: string, before: string) {
  const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(never)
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

describe('a stash arriving while recovery is running', () => {
  it('is kept for the next start', async () => {
    lostHole({ score: 7 }, { score: 5 })
    stashUnsaved()
    const real = db.transaction.bind(db)
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(((...args: unknown[]) => {
      // Another tab closes with a note while this replay is under way.
      const stash = JSON.parse(store.get('golftrax.unsaved')!)
      stash[id] = { ...stash[id], notes: 'late', notesWas: [(stash[id].notes ?? 'start')] }
      store.set('golftrax.unsaved', JSON.stringify(stash))
      return (real as (...a: unknown[]) => unknown)(...args)
    }) as never)
    await recoverUnsaved()
    spy.mockRestore()
    await recoverUnsaved()
    expect((await row()).notes).toBe('late')
    expect((await row()).holes[0].score).toBe(7)
    expect(store.size).toBe(0)
  })
})

describe('a save cut off by closing the app', () => {
  it('finishes at the next start, even if no pagehide ever fired', async () => {
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(never)
    void saveRoundFinal(id)
    spy.mockRestore()
    expect((await row()).status).toBe('draft')
    await recoverUnsaved()
    expect((await row()).status).toBe('complete')
    expect(store.size).toBe(0)
  })

  it('survives another edit of the same round being saved meanwhile', async () => {
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(never)
    void saveRoundFinal(id)
    spy.mockRestore()
    saveNotes(id, 'later', 'start')
    await settle()
    await recoverUnsaved()
    expect((await row()).status).toBe('complete')
  })

  it('leaves nothing behind once saved, or once the golfer is told it failed', async () => {
    await saveRoundFinal(id)
    expect((await row()).status).toBe('complete')
    expect(store.size).toBe(0)

    const spy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('quota') as never)
    await expect(saveRoundFinal(id)).rejects.toThrow('quota')
    spy.mockRestore()
    expect(store.size).toBe(0)
  })

  it('does not bring back or save a round deleted since', async () => {
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(never)
    void saveRoundFinal(id)
    spy.mockRestore()
    await db.rounds.update(id, { deletedAt: '2026-07-02T00:00:00.000Z' })
    await recoverUnsaved()
    expect((await row()).status).toBe('draft')
  })
})

describe('a long burst of typing', () => {
  const stashed = () => JSON.parse(store.get('golftrax.unsaved')!)[id]
  const type = (text: string, before: string) => {
    let last = before
    for (const ch of text) {
      saveNotes(id, last + ch, last)
      last += ch
    }
    return last
  }

  it('keeps a bounded history and still recovers the whole note', async () => {
    const spy = vi.spyOn(db, 'transaction').mockImplementation(never)
    const typed = type('x'.repeat(500), 'start')
    stashUnsaved()
    spy.mockRestore()
    expect(stashed().notesWas.length).toBeLessThanOrEqual(25)
    await recoverUnsaved()
    expect((await row()).notes).toBe(typed)
  })

  it('forgets values once a later one is committed', async () => {
    const typed = type('abc', 'start')
    await settle()
    const spy = vi.spyOn(db, 'transaction').mockImplementation(never)
    type('de', typed)
    stashUnsaved()
    spy.mockRestore()
    expect(stashed().notesWas).toEqual([typed, `${typed}d`])
    await recoverUnsaved()
    expect((await row()).notes).toBe(`${typed}de`)
  })

  it('keeps later keystrokes when an earlier write of the same text commits', async () => {
    const real = db.transaction.bind(db) as unknown as (...args: unknown[]) => never
    let writes = 0
    // Only the first write's transaction happens (with those nested inside it).
    const spy = vi.spyOn(db, 'transaction').mockImplementation(((...args: unknown[]) =>
      Dexie.currentTransaction || writes++ === 0 ? real(...args) : never()) as never)
    saveNotes(id, 'a', 'start')
    saveNotes(id, 'ab', 'a')
    saveNotes(id, 'a', 'ab')
    await settle()
    // Only the second write lands before the page goes.
    await db.rounds.update(id, { notes: 'ab' })
    stashUnsaved()
    spy.mockRestore()
    await recoverUnsaved()
    expect((await row()).notes).toBe('a')
  })
})

describe('a tap that lands as sync swaps the round underneath', () => {
  /** Saved rounds in this round's copy chain, as [score of hole 1, note]. */
  const chain = async () =>
    (await db.rounds.toArray())
      .filter((r) => r.id.startsWith(id))
      .map((r) => [r.holes[0].score ?? null, r.notes ?? ''])
      .sort()

  it('keeps the score the screen never showed', async () => {
    await db.rounds.update(id, { status: 'complete' })
    await updateHolesInRound(id, [{ index: 0, patch: { score: 3 } }])
    saveHolePatch(id, { index: 0, patch: { score: 16 } }, { score: undefined })
    await settle()
    expect((await row()).holes[0].score).toBe(16)
    expect((await chain()).map((c) => c[0])).toEqual([16, 3])
  })

  it('keeps the note the screen never showed', async () => {
    await db.rounds.update(id, { status: 'complete', notes: 'from the other phone' })
    saveNotes(id, 'm', '')
    saveNotes(id, 'mine', 'm')
    await settle()
    expect((await chain()).map((c) => c[1])).toEqual(['from the other phone', 'mine'])
  })

  it('makes no copy for ordinary quick edits', async () => {
    await db.rounds.update(id, { status: 'complete', notes: 'start' })
    saveHolePatch(id, { index: 0, patch: { score: 1 } }, { score: 5 })
    saveHolePatch(id, { index: 0, patch: { score: 16 } }, { score: 1 })
    saveNotes(id, 'start!', 'start')
    saveNotes(id, 'start!!', 'start!')
    await settle()
    expect(await chain()).toEqual([[16, 'start!!']])
  })
})
