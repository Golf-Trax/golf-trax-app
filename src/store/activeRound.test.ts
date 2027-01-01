// fake-indexeddb must be installed before the Dexie singleton is imported.
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import { importBackup } from '@/db/backup'
import { deleteRound, finalizeRound, updateHolesInRound, updateRoundNotes } from '@/db/roundsRepo'
import type { Round } from '@/db/types'
import { recoverUnsaved, saveNotes, stashUnsaved } from '@/db/unsaved'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { roundFromSeed } from '@/domain/watchLink'
import { useActiveRound } from './activeRound'

/**
 * The store's in-memory copy must never overwrite changes made to the row by
 * anyone else (save, notes, summary edits, restore, sync, another tab).
 */

const ID = 'r1'

function round(overrides: Partial<Round> = {}): Round {
  return {
    id: ID,
    courseId: 'c1',
    courseName: 'Pine Ridge',
    clubName: 'Pine Ridge GC',
    gender: 'male',
    teeName: 'Blue',
    roundLength: 'front9',
    status: 'draft',
    date: '2026-07-01T12:00:00.000Z',
    holes: [1, 2, 3].map((n) => ({ holeNumber: n, par: 4, handicap: n, yardage: 400 })),
    updatedAt: '2026-07-01T14:00:00.000Z',
    dirty: 1,
    owner: 'local',
    ...overrides,
  }
}

const row = async () => (await db.rounds.get(ID))!
const store = () => useActiveRound.getState()
const tap = (index: number, score: number) => store().patchHole(index, { score })

/** Wait for fire-and-forget writes and the store's refresh to finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

beforeEach(async () => {
  store().clear()
  await settle()
  await db.rounds.clear()
  await db.courses.clear()
  await db.rounds.add(round())
  await store().load(ID)
})

describe('a stale in-memory copy never overwrites the stored round', () => {
  it('keeps a saved round saved when the golfer goes back and taps', async () => {
    tap(0, 4)
    await finalizeRound(ID)
    tap(1, 5)
    await settle()
    const r = await row()
    expect(r.status).toBe('complete')
    expect(r.holes.map((h) => h.score)).toEqual([4, 5, undefined])
    expect(r.totalScore).toBe(9)
  })

  it('keeps notes typed on the summary', async () => {
    await updateRoundNotes(ID, 'windy, played with Sam')
    tap(0, 4)
    await settle()
    expect((await row()).notes).toBe('windy, played with Sam')
  })

  it('keeps a hole edited on the summary', async () => {
    await updateHolesInRound(ID, [{ index: 2, patch: { score: 7, putts: 3 } }])
    tap(0, 4)
    await settle()
    expect((await row()).holes.map((h) => h.score)).toEqual([4, undefined, 7])
    expect(store().round?.holes[2].score).toBe(7)
  })

  it('keeps a backup restored underneath it', async () => {
    const restored = round({
      status: 'complete',
      notes: 'from backup',
      updatedAt: '2026-07-02T00:00:00.000Z', // newer than the device copy
    })
    restored.holes[2].score = 6
    await importBackup({ courses: [], rounds: [restored], profile: null })
    tap(0, 4)
    await settle()
    const r = await row()
    expect(r.status).toBe('complete')
    expect(r.notes).toBe('from backup')
    expect(r.holes.map((h) => h.score)).toEqual([4, undefined, 6])
  })

  it('keeps the sync version and owner written underneath it', async () => {
    await db.rounds.update(ID, { version: 3, owner: 'auth0|matt' })
    tap(0, 4)
    await settle()
    expect(await row()).toMatchObject({ version: 3, owner: 'auth0|matt', dirty: 1 })
  })

  it('does not resurrect a round deleted elsewhere', async () => {
    await deleteRound(ID)
    tap(0, 4)
    await settle()
    expect(await db.rounds.get(ID)).toBeUndefined()
    expect(store().status).toBe('not-found')
  })

  it('shows changes made elsewhere (another tab) without a reload', async () => {
    await updateHolesInRound(ID, [{ index: 1, patch: { score: 8 } }])
    await settle()
    expect(store().round?.holes[1].score).toBe(8)
  })
})

describe('rapid input', () => {
  it('updates memory synchronously', () => {
    tap(0, 4)
    expect(store().round?.holes[0].score).toBe(4)
  })

  it('keeps every field from back-to-back taps', async () => {
    tap(0, 4)
    store().patchHole(0, { putts: 2 })
    store().patchHole(0, { fairwayHit: true })
    tap(1, 5)
    await settle()
    const r = await row()
    expect(r.holes[0]).toMatchObject({ score: 4, putts: 2, fairwayHit: true, gir: true })
    expect(r.holes[1].score).toBe(5)
  })

  it('keeps every field from back-to-back summary edits', async () => {
    await Promise.all([
      updateHolesInRound(ID, [{ index: 0, patch: { score: 4 } }]),
      updateHolesInRound(ID, [{ index: 0, patch: { putts: 2 } }]),
      updateHolesInRound(ID, [{ index: 1, patch: { score: 5 } }]),
    ])
    const r = await row()
    expect(r.holes[0]).toMatchObject({ score: 4, putts: 2 })
    expect(r.holes[1].score).toBe(5)
  })

  it('never shows an older value while writes are still landing', async () => {
    const seen: (number | undefined)[] = []
    const stop = useActiveRound.subscribe((s) => seen.push(s.round?.holes[0].score))
    for (let n = 1; n <= 9; n += 1) {
      tap(0, n)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await settle()
    stop()
    expect(seen).toEqual([...seen].sort((a, b) => a! - b!))
    expect((await row()).holes[0].score).toBe(9)
  })
})

describe('a refresh before the write commits', () => {
  it('replays the stashed edits on the next start', async () => {
    const items = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => items.set(k, v),
      removeItem: (k: string) => items.delete(k),
    })
    // Neither write lands, as when the page unloads first. Each is one transaction.
    const never = () => new Promise(() => {}) as never
    const writes = vi
      .spyOn(db, 'transaction')
      .mockImplementationOnce(never)
      .mockImplementationOnce(never)
    tap(0, 4)
    saveNotes(ID, 'windy', '')
    stashUnsaved() // what `pagehide` does
    writes.mockRestore()
    await recoverUnsaved()
    expect(await row()).toMatchObject({ notes: 'windy', totalScore: 4 })
    expect(items.size).toBe(0)
    vi.unstubAllGlobals()
  })
})

describe('a write that fails', () => {
  beforeEach(async () => {
    await Promise.all([db.rounds.clear(), db.scoreOps.clear()])
    useActiveRound.getState().clear()
    await db.rounds.add(roundFromSeed(VECTOR_SEED, new Date().toISOString()))
    await useActiveRound.getState().load(VECTOR_SEED.id)
  })

  it('names a hole that was not saved until that hole is, whatever else is saved', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = vi.spyOn(db.scoreOps, 'bulkPut').mockRejectedValueOnce(new Error('disk full'))
    const { patchHole } = useActiveRound.getState()
    const first = VECTOR_SEED.holes[0].holeNumber

    patchHole(0, { score: 5 })
    await vi.waitFor(() => expect(useActiveRound.getState().unsaved).toEqual([first]))
    broken.mockRestore()

    patchHole(1, { score: 4 })
    await vi.waitFor(async () =>
      expect((await db.rounds.get(VECTOR_SEED.id))?.holes[1].score).toBe(4),
    )
    expect(useActiveRound.getState().unsaved).toEqual([first])

    patchHole(0, { score: 5 })
    await vi.waitFor(() => expect(useActiveRound.getState().unsaved).toEqual([]))
    expect((await db.rounds.get(VECTOR_SEED.id))?.holes[0].score).toBe(5)
    quiet.mockRestore()
  })
})
