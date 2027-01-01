import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { roundFromSeed } from '@/domain/watchLink'
import { useActiveRound } from './activeRound'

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
