import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyOps, conflictsIn, enterScore, explainRound, finishRound, mergeOps, winnerOf, type ScoreOp } from './scoreOps'
import { buildVectors, VECTOR_SEED } from './scoreVectors'
import { roundFromSeed } from './watchLink'

let n = 0
const newId = () => (++n).toString(16).padStart(16, '0')
const phone = (now: number) => ({ device: 'p-00000001', now, newId })
const watch = (now: number) => ({ device: 'w-00000002', now, newId })
const blank = () => roundFromSeed(VECTOR_SEED, VECTOR_SEED.date)

describe('score ops', () => {
  it('keeps both values when phone and watch disagree, latest first', () => {
    const p = enterScore([], 'r1', 7, { score: 4 }, phone(100))
    const w = enterScore([], 'r1', 7, { score: 5 }, watch(200))
    for (const ops of [mergeOps(p, w), mergeOps(w, p)]) {
      expect(winnerOf(ops, 7, 'score')).toBe(5)
      expect(conflictsIn(ops)).toEqual([
        { hole: 7, field: 'score', values: [5, 4], devices: ['w-00000002', 'p-00000001'] },
      ])
    }
  })

  it('lets a correction win however wrong the clock is', () => {
    const w = enterScore([], 'r1', 1, { score: 6 }, watch(9_999_999))
    const fix = enterScore(w, 'r1', 1, { score: 5 }, phone(1))
    expect(winnerOf(mergeOps(w, fix), 1, 'score')).toBe(5)
    expect(conflictsIn(mergeOps(w, fix))).toEqual([])
  })

  it('settles a conflict by choosing, even choosing the value already shown', () => {
    const p = enterScore([], 'r1', 7, { score: 4 }, phone(100))
    const w = enterScore([], 'r1', 7, { score: 5 }, watch(200))
    const both = mergeOps(p, w)
    const choice = enterScore(both, 'r1', 7, { score: 5 }, phone(300))
    expect(choice).toHaveLength(1)
    expect(conflictsIn(mergeOps(both, choice))).toEqual([])
  })

  it('does not count agreement as a conflict, and repeats write nothing', () => {
    const p = enterScore([], 'r1', 7, { score: 4, putts: 2 }, phone(100))
    const w = enterScore([], 'r1', 7, { score: 4, putts: 2 }, watch(200))
    const both = mergeOps(p, w)
    expect(conflictsIn(both)).toEqual([])
    expect(enterScore(both, 'r1', 7, { score: 4, putts: 2 }, phone(300))).toEqual([])
    expect(enterScore([], 'r1', 7, { score: null }, phone(1))).toEqual([])
  })

  it('touches only the fields the new ops name, so a cloud pull is not undone', () => {
    const old = enterScore([], 'r1', 3, { score: 5 }, phone(1))
    const pulled = applyOps(blank(), old, old)
    pulled.holes[2].score = 6 // another phone's edit, via the cloud
    const late = enterScore([], 'r1', 4, { score: 4, putts: 2 }, watch(2))
    const next = applyOps(pulled, mergeOps(old, late), late)
    expect(next.holes[2].score).toBe(6)
    expect(next.holes[3]).toMatchObject({ score: 4, putts: 2, gir: true })
  })

  it('applies a late score to a finished round and reports no-ops by identity', () => {
    const fin = finishRound([], 'r1', watch(5))
    const done = applyOps(blank(), fin, fin)
    expect(done.status).toBe('complete')
    const late = enterScore(fin, 'r1', 9, { score: 4 }, phone(6))
    const after = applyOps(done, mergeOps(fin, late), late)
    expect(after).toMatchObject({ status: 'complete', totalScore: 4 })
    expect(applyOps(after, mergeOps(fin, late), late)).toBe(after)
  })

  it('explains scores no op accounts for, once', () => {
    const r = blank()
    Object.assign(r.holes[0], { score: 5, putts: 2, fairwayHit: false })
    const base = explainRound(r, [], phone(10))
    expect(base.map((o) => [o.id, o.value])).toEqual([
      ['base-1-score', 5],
      ['base-1-putts', 2],
      ['base-1-fairway', 0],
    ])
    expect(explainRound(r, base, phone(10))).toEqual([])
    r.holes[0].score = 6
    const fix = explainRound(r, base, phone(10))
    expect(fix).toMatchObject([{ value: 6, over: ['base-1-score'] }])
    expect(explainRound(r, [...base, ...fix], phone(10))).toEqual([])
  })

  it('converges whatever the order, repetition or grouping of messages', () => {
    for (const c of buildVectors().merges) {
      const ops = (c.steps as { ops?: ScoreOp[] }[]).flatMap((s) => s.ops ?? [])
      const shuffled = [...ops].sort((a, b) => a.id.charCodeAt(15) - b.id.charCodeAt(15))
      const a = mergeOps([], [...ops, ...shuffled])
      const b = mergeOps(shuffled.slice(0, 5), ops)
      expect(conflictsIn(a)).toEqual(conflictsIn(b))
      expect(applyOps(blank(), a, a).holes).toEqual(applyOps(blank(), b, b).holes)
    }
  })

  it('matches the vectors the Kotlin and Swift cores are held to', () => {
    const file = path.resolve(__dirname, '../../conformance/score-vectors.json')
    const text = JSON.stringify(buildVectors()) + '\n'
    if (process.env.UPDATE_VECTORS || !existsSync(file)) writeFileSync(file, text)
    expect(readFileSync(file, 'utf8')).toBe(text)
  })
})
