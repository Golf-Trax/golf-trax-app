import { describe, expect, it } from 'vitest'
import type { Round } from '@/db/types'
import { conflictsIn, enterScore, explainRound, mergeOps, parseOp, MAX_T, type ScoreOp } from './scoreOps'
import { CLOUD_DEVICE, mergePull, needsMerge, toSyncPayload, type SyncRound } from './sync'
import { cardOf } from './serverCard'

const hole = (holeNumber: number, score?: number) => ({
  holeNumber, par: 4, handicap: holeNumber, yardage: 400, ...(score !== undefined && { score }),
})
const card = (scores: (number | undefined)[], over: Partial<Round> = {}): Round => ({
  id: 'r1', courseId: '1', courseName: 'C', clubName: 'C', gender: 'male', teeName: 'Blue',
  roundLength: '18', status: 'complete', date: '2026-06-01T00:00:00.000Z',
  holes: scores.map((s, i) => hole(i + 1, s)),
  updatedAt: '2026-06-01T12:00:00.000Z', dirty: 1, owner: 'local', ...over,
})
const cloud = (scores: (number | undefined)[], over: Partial<Round> = {}): SyncRound => {
  return toSyncPayload(card(scores, { version: 1, ...over }))
}
let n = 0
const ctx = (now: number, device = 'p-00000001') => ({
  device, now, newId: () => (++n).toString(16).padStart(16, '0'),
})
const T = Date.parse('2026-06-01T12:00:00.000Z')
const scoresOf = (r: Round) => r.holes.map((h) => h.score)
const tap = (ops: ScoreOp[], h: number, score: number | null, now = T, device?: string) =>
  mergeOps(ops, enterScore(ops, 'r1', h, { score }, ctx(now, device)))
const merge = (local: Round, ops: ScoreOp[], remote: SyncRound) => {
  const all = mergeOps(ops, explainRound(local, ops, ctx(T)))
  const out = mergePull(local, all, remote, 'u')
  return { ...out, all: mergeOps(all, out.added) }
}

describe('needsMerge', () => {
  const local = card([5])
  it('is for newer live rounds over unsynced live ones only', () => {
    expect(needsMerge(local, cloud([4]))).toBe(true)
    expect(needsMerge(null, cloud([4]))).toBe(false)
    expect(needsMerge({ ...local, dirty: 0 }, cloud([4]))).toBe(false)
    expect(needsMerge({ ...local, version: 1 }, cloud([4]))).toBe(false)
    expect(needsMerge(local, cloud([4], { deletedAt: 'x' }))).toBe(false)
    expect(needsMerge({ ...local, deletedAt: 'x' }, cloud([4]))).toBe(false)
  })
})

describe('mergePull', () => {
  it('keeps a local score where the cloud is blank', () => {
    const out = merge(card([5, 6]), tap(tap([], 1, 5), 2, 6), cloud([5]))
    expect(scoresOf(out.round)).toEqual([5, 6])
    expect(out.added).toEqual([])
    expect(out.round).toMatchObject({ version: 1, dirty: 1, owner: 'u', totalScore: 11 })
  })

  it('keeps a correction of the score the cloud still has', () => {
    const out = merge(card([6], { base: cardOf(card([5])) }), tap(tap([], 1, 5), 1, 6), cloud([5]))
    expect(scoresOf(out.round)).toEqual([6])
    expect(out.added).toEqual([])
  })

  it('keeps a clear of the score the cloud still has', () => {
    const local = card([undefined], { base: cardOf(card([5])) })
    const out = merge(local, tap(tap([], 1, 5), 1, null), cloud([5]))
    expect(out.added).toEqual([])
    expect(scoresOf(out.round)).toEqual([undefined])
  })

  it('takes a score only the cloud has, with no conflict', () => {
    const out = merge(card([5, undefined]), tap([], 1, 5), cloud([5, 4]))
    expect(scoresOf(out.round)).toEqual([5, 4])
    expect(conflictsIn(out.all)).toEqual([])
  })

  it.each([
    ['later', '2026-06-01T13:00:00.000Z', 4],
    ['earlier', '2026-06-01T11:00:00.000Z', 5],
    ['unreadable', 'soon', 5],
  ])('shows a real disagreement; a %s cloud edit resolves as any op would', (_n, updatedAt, shown) => {
    const out = merge(card([5]), tap([], 1, 5), cloud([4], { updatedAt }))
    expect(scoresOf(out.round)).toEqual([shown])
    expect(conflictsIn(out.all)[0].values.sort()).toEqual([4, 5])
    expect(out.added[0]).toMatchObject({ device: CLOUD_DEVICE, over: [] })
    expect(parseOp(out.added[0], 'r1', [1])).toEqual(out.added[0])
  })

  it('is deterministic, and repeating it adds nothing', () => {
    const local = card([5])
    const ops = tap([], 1, 5)
    const remote = cloud([4], { updatedAt: '9999-01-01T00:00:00.000Z' })
    const once = merge(local, ops, remote)
    expect(merge(local, ops, remote).added).toEqual(once.added)
    expect(once.added[0].t).toBe(MAX_T)
    const twice = merge(once.round, once.all, remote)
    expect(twice.added).toEqual([])
    expect(twice.round).toEqual(once.round)
  })

  it('tells two versions, holes, fields and values apart', () => {
    const r1 = cloud([4, 4], { version: 1 })
    r1.holes[0].putts = 2
    const ids = [
      ...merge(card([5, 5]), tap(tap([], 1, 5), 2, 5), r1).added,
      ...merge(card([5, 5]), tap(tap([], 1, 5), 2, 5), cloud([3, 5], { version: 1 })).added,
      ...merge(card([5, 5]), tap(tap([], 1, 5), 2, 5), cloud([4, 5], { version: 2 })).added,
    ].map((o) => o.id)
    expect(new Set(ids).size).toBe(5)
  })

  it('keeps the card when the cloud value could not be an op', () => {
    expect(scoresOf(merge(card([5]), tap([], 1, 5), cloud([99])).round)).toEqual([5])
    expect(scoresOf(merge(card([undefined, 5]), tap([], 2, 5), cloud([99, 5])).round)).toEqual([99, 5])
  })

  it('takes the cloud’s notes, but not over nothing', () => {
    const ops = tap([], 1, 5)
    expect(merge(card([5], { notes: 'a' }), ops, cloud([5], { notes: 'b' })).round.notes).toBe('b')
    expect(merge(card([5], { notes: 'a' }), ops, cloud([5])).round.notes).toBe('a')
  })
})

describe('mergePull against what the server last had', () => {
  const edited = (scores: (number | undefined)[], was: (number | undefined)[], over: Partial<Round> = {}) =>
    card(scores, { base: cardOf(card(was)), version: 1, ...over })

  it('takes a value only the cloud changed, though this log has held it before', () => {
    const ops = tap(tap([], 1, 5), 1, 4)
    const out = merge(edited([4], [4]), ops, cloud([5], { version: 2, updatedAt: '2000-01-01T00:00:00.000Z' }))
    expect(scoresOf(out.round)).toEqual([5])
    expect(conflictsIn(out.all)).toEqual([])
  })

  it('gives a value that returns an id the log has not used', () => {
    const remote = cloud([5], { version: 2 })
    const first = merge(edited([4], [4]), tap([], 1, 4), remote)
    const again = merge(edited([4], [4]), tap(first.all, 1, 4, T + 5000), remote)
    expect(again.added).toHaveLength(1)
    expect(again.added[0].id).not.toBe(first.added[0].id)
    expect(scoresOf(again.round)).toEqual([5])
  })

  it('distrusts the base of an unanswered push only once others have written since', () => {
    const local = edited([5], [4])
    local.base!.unsure = 1
    const ops = tap([], 1, 5)
    expect(conflictsIn(merge(local, ops, cloud([4], { version: 2 })).all)).toEqual([])
    expect(conflictsIn(merge(local, ops, cloud([4], { version: 3 })).all)).toHaveLength(1)
  })

  it('records the cloud card as the new base, and repeating the pull adds nothing', () => {
    const once = merge(edited([4, 6], [4, undefined]), tap(tap([], 1, 4), 2, 6), cloud([5], { version: 2 }))
    expect(once.round.base).toEqual(cardOf(card([5])))
    expect(merge(once.round, once.all, cloud([5], { version: 2 })).added).toEqual([])
  })
})
