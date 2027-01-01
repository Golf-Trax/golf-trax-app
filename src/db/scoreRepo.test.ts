import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from './db'
import { deleteRound, finalizeRound, getRound, updateHoleInRound } from './roundsRepo'
import { buildPhoneMessage, enterHoleScore, opsOf, receiveWatchMessage, retryKeptMessages } from './scoreRepo'
import { enterScore, finishRound, type ScoreOp } from '@/domain/scoreOps'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { roundFromSeed } from '@/domain/watchLink'
import { useActiveRound } from '@/store/activeRound'

const NOW = Date.parse('2026-06-01T13:00:00Z')
let n = 0
const watchCtx = (now = NOW) => ({
  device: 'w-00000002',
  now,
  newId: () => (++n).toString(16).padStart(16, '0'),
})
const fromWatch = (ops: ScoreOp[], seed = VECTOR_SEED) =>
  JSON.stringify({ v: 1, kind: 'watch', device: 'w-00000002', sentAt: NOW, rounds: [{ seed, ops }] })

beforeEach(async () => {
  await Promise.all([db.rounds, db.scoreOps, db.linkState, db.courses].map((t) => t.clear()))
  useActiveRound.getState().clear()
  await db.rounds.add({ ...roundFromSeed(VECTOR_SEED, '2026-06-01T12:00:00.000Z'), dirty: 0 })
})

describe('score repository', () => {
  it('merges watch scores into holes the phone also scored', async () => {
    await enterHoleScore('r1', 1, { score: 5 }, NOW)
    await receiveWatchMessage(fromWatch(enterScore([], 'r1', 2, { score: 3, putts: 1 }, watchCtx())), NOW)
    const r = await getRound('r1')
    expect(r?.holes[0].score).toBe(5)
    expect(r?.holes[1]).toMatchObject({ score: 3, putts: 1 })
    expect(r).toMatchObject({ totalScore: 8, dirty: 1 })
  })

  it('does not let the open entry screen overwrite a score from the watch', async () => {
    await useActiveRound.getState().load('r1')
    const message = fromWatch(enterScore([], 'r1', 2, { score: 3 }, watchCtx()))
    useActiveRound.getState().patchHole(0, { score: 5 })
    await receiveWatchMessage(message, NOW)
    useActiveRound.getState().patchHole(0, { putts: 2 })
    await expect.poll(async () => (await getRound('r1'))?.holes[0].putts).toBe(2)
    expect((await getRound('r1'))?.holes[1].score).toBe(3)
    await expect.poll(() => useActiveRound.getState().round?.holes[1].score).toBe(3)
    expect(useActiveRound.getState().round?.holes[0]).toMatchObject({ score: 5, putts: 2 })
  })

  it('follows the watch to the next open hole, but not away from one being entered', async () => {
    await useActiveRound.getState().load('r1')
    const first = enterScore([], 'r1', 1, { score: 4 }, watchCtx())
    await receiveWatchMessage(fromWatch(first), NOW)
    await expect.poll(() => useActiveRound.getState().currentIndex).toBe(1)
    useActiveRound.getState().patchHole(1, { putts: 2 })
    await expect.poll(async () => (await getRound('r1'))?.holes[1].putts).toBe(2)
    const second = enterScore(first, 'r1', 2, { score: 3 }, watchCtx())
    await receiveWatchMessage(fromWatch([...first, ...second]), NOW)
    await expect.poll(() => useActiveRound.getState().round?.holes[1].score).toBe(3)
    expect(useActiveRound.getState().currentIndex).toBe(1)
  })

  it('leaves the round untouched when a message repeats', async () => {
    const m = fromWatch(enterScore([], 'r1', 2, { score: 3 }, watchCtx()))
    await receiveWatchMessage(m, NOW)
    await db.rounds.update('r1', { dirty: 0 })
    expect(await receiveWatchMessage(m, NOW + 1)).toEqual({ changed: [], finished: [] })
    expect((await getRound('r1'))?.dirty).toBe(0)
  })

  it('rebuilds a round this phone lost, and reports a finish', async () => {
    await db.rounds.clear()
    const score = enterScore([], 'r1', 2, { score: 3 }, watchCtx())
    const ops = [...score, ...finishRound(score, 'r1', watchCtx())]
    expect(await receiveWatchMessage(fromWatch(ops), NOW)).toEqual({ changed: ['r1'], finished: ['r1'] })
    expect(await getRound('r1')).toMatchObject({ status: 'complete', totalScore: 3, owner: 'local' })
  })

  it('never revives a deleted round, and tells the watch it is gone', async () => {
    await deleteRound('r1')
    await receiveWatchMessage(fromWatch(enterScore([], 'r1', 2, { score: 3 }, watchCtx())))
    expect(await getRound('r1')).toBeUndefined()
    expect(await opsOf('r1')).toEqual([])
    expect((await buildPhoneMessage(null)).gone).toEqual(['r1'])
  })

  it('publishes scores entered before the log existed, and edits after finishing', async () => {
    const r = (await db.rounds.get('r1'))!
    r.holes[4].score = 6
    await db.rounds.put(r)
    await finalizeRound('r1')
    await updateHoleInRound('r1', 4, { score: 5 })
    const m = await buildPhoneMessage(null)
    const five = m.rounds[0].ops.filter((o) => o.hole === 5)
    expect(five.map((o) => o.value)).toEqual(expect.arrayContaining([6, 5]))
    expect(await getRound('r1')).toMatchObject({ status: 'complete', totalScore: 5 })
  })

  it('refuses an impossible score instead of pretending to save it', async () => {
    await expect(enterHoleScore('r1', 1, { score: 99 }, NOW)).rejects.toThrow('out of range')
    await expect(enterHoleScore('r1', 12, { score: 4 }, NOW)).rejects.toThrow('out of range')
    expect(await opsOf('r1')).toEqual([])
  })

  it('keeps a message from a newer watch app until it can read it', async () => {
    await receiveWatchMessage('{"v":2,"kind":"watch"}', NOW)
    await retryKeptMessages(NOW)
    expect(await db.linkState.where('id').startsWith('inbox:').count()).toBe(1)
  })
})
