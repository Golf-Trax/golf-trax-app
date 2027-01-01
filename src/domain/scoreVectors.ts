/**
 * Generates `conformance/score-vectors.json`, the shared proof that the
 * TypeScript, Kotlin and Swift score cores agree. Deterministic (seeded), so the
 * test that compares the file with this output fails if a rule changes without
 * the vectors — and therefore the ports — being updated:
 * `UPDATE_VECTORS=1 npx vitest run src/domain/scoreOps.test.ts`.
 */
import type { Round } from '@/db/types'
import { roundFromSeed, parseMessage, parseSeed, watchMayDrop, type RoundSeed } from './watchLink'
import {
  applyOps,
  conflictsIn,
  enterScore,
  finishRound,
  headsOf,
  holeValue,
  isDone,
  mergeOps,
  parseOp,
  type ScoreEntry,
  type ScoreOp,
} from './scoreOps'

export const VECTOR_SEED: RoundSeed = {
  id: 'r1',
  courseId: 'c1',
  courseName: 'Vector “Links” Ⅱ',
  clubName: 'Vector',
  gender: 'female',
  teeName: 'White',
  roundLength: 'front9',
  date: '2026-06-01T12:00:00.000Z',
  holes: [4, 3, 5, 4, 4, 3, 5, 4, 4].map((par, i) => ({
    holeNumber: i + 1,
    par,
    handicap: i + 1,
    yardage: 100 * par,
  })),
}

function rng(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function view(ops: ScoreOp[]) {
  const card: Round = applyOps(roundFromSeed(VECTOR_SEED, VECTOR_SEED.date), ops, ops)
  return {
    holes: card.holes.map((h) => ({
      holeNumber: h.holeNumber,
      score: holeValue(h, 'score'),
      putts: holeValue(h, 'putts'),
      fairway: holeValue(h, 'fairway'),
    })),
    done: isDone(ops),
    conflicts: conflictsIn(ops).map(({ hole, field, values }) => ({ hole, field, values })),
  }
}

/** Two devices entering, correcting and occasionally hearing from each other. */
function mergeCase(n: number) {
  const r = rng(n)
  const pick = (k: number) => Math.floor(r() * k)
  const logs: ScoreOp[][] = [[], []]
  const devices = ['p-00000001', 'w-00000002']
  let id = n * 1000
  const steps: unknown[] = []
  let now = 1_000_000
  const taps = 6 + pick(40)
  for (let i = 0; i < taps; i++) {
    const who = pick(2)
    now += pick(5) * 1000
    // One device's clock is sometimes badly wrong, as after a flat battery.
    const clock = n % 3 === 0 && who === 1 ? pick(2000) : now
    const ids: string[] = []
    const ctx = {
      device: devices[who],
      now: clock,
      newId: () => {
        const hex = (++id).toString(16).padStart(16, '0')
        ids.push(hex)
        return hex
      },
    }
    if (pick(6) === 0) {
      logs[who] = mergeOps(logs[who], logs[1 - who])
      steps.push({ device: devices[who], hears: devices[1 - who] })
      continue
    }
    let fresh: ScoreOp[]
    if (pick(25) === 0) {
      fresh = finishRound(logs[who], 'r1', ctx)
      steps.push({ device: devices[who], now: clock, finish: true, ids, ops: fresh })
    } else {
      const hole = 1 + pick(4)
      const entry: ScoreEntry = {}
      if (pick(8) !== 0) entry.score = pick(10) === 0 ? null : 2 + pick(5)
      if (pick(3) !== 0) entry.putts = pick(10) === 0 ? null : pick(4)
      if (pick(3) === 0) entry.fairway = pick(5) === 0 ? null : pick(2) === 0 ? 0 : 1
      fresh = enterScore(logs[who], 'r1', hole, entry, ctx)
      steps.push({ device: devices[who], now: clock, hole, entry, ids, ops: fresh })
    }
    logs[who] = [...logs[who], ...fresh]
  }
  const merged = mergeOps(logs[0], logs[1])
  const heads = [...new Set(merged.map((o) => `${o.hole}/${o.field}`))].sort().map((k) => {
    const [hole, field] = k.split('/')
    return { hole: Number(hole), field, ids: headsOf(merged, Number(hole), field as never).map((h) => h.id) }
  })
  return { name: `two-devices-${n}`, steps, heads, card: view(merged) }
}

const good: ScoreOp = {
  id: '00000000000000aa',
  round: 'r1',
  hole: 3,
  field: 'score',
  value: 5,
  t: 1798777480123,
  device: 'w-00000002',
  over: ['00000000000000ab'],
}

const OP_CASES: unknown[] = [
  good,
  { ...good, extra: true },
  { ...good, id: 'base-3-score', device: 'base', t: 0, over: [] },
  { ...good, id: 'base-3-done' },
  { ...good, id: 'AA000000000000AA' },
  { ...good, id: 'aa' },
  { ...good, id: '00000000000000aa\n' },
  { ...good, id: 7 },
  { ...good, round: 'r2' },
  { ...good, hole: 10 },
  { ...good, hole: 0 },
  { ...good, hole: 3.5 },
  { ...good, hole: '3' },
  { ...good, value: 0 },
  { ...good, value: 30 },
  { ...good, value: 31 },
  { ...good, value: 4.5 },
  { ...good, value: '5' },
  { ...good, value: true },
  { ...good, value: null },
  { ...good, field: 'putts', value: 0 },
  { ...good, field: 'putts', value: 21 },
  { ...good, field: 'fairway', value: 1 },
  { ...good, field: 'fairway', value: 2 },
  { ...good, field: 'done', hole: 0, value: 1 },
  { ...good, field: 'done', hole: 3, value: 1 },
  { ...good, field: 'done', hole: 0, value: null },
  { ...good, field: 'gir' },
  { ...good, t: -1 },
  { ...good, t: 1.5 },
  { ...good, t: 1e300 },
  { ...good, t: 4_102_444_800_000 },
  { ...good, t: 4_102_444_800_001 },
  { ...good, device: 'x-00000002' },
  { ...good, device: 'w-2' },
  { ...good, over: null },
  { ...good, over: [1] },
  { ...good, over: ['nope'] },
  null,
  'op',
  [],
]

const seedText = (patch: object) => ({ ...VECTOR_SEED, ...patch })
const SEED_CASES: unknown[] = [
  VECTOR_SEED,
  seedText({ extra: 1 }),
  seedText({ id: '' }),
  seedText({ gender: 'x' }),
  seedText({ roundLength: '9' }),
  seedText({ holes: [] }),
  seedText({ holes: [VECTOR_SEED.holes[0], VECTOR_SEED.holes[0]] }),
  seedText({ holes: [{ ...VECTOR_SEED.holes[0], holeNumber: 19 }] }),
  seedText({ holes: [{ ...VECTOR_SEED.holes[0], yardage: 401.5 }] }),
  seedText({ holes: [{ ...VECTOR_SEED.holes[0], par: '4' }] }),
  null,
]

const phone = (over: object) =>
  JSON.stringify({
    v: 1,
    kind: 'phone',
    device: 'p-00000001',
    sentAt: 5,
    active: 'r1',
    rounds: [{ seed: VECTOR_SEED, ops: [good, { ...good, value: 99 }] }],
    gone: ['r9'],
    ...over,
  })

const MESSAGE_CASES: string[] = [
  phone({}),
  phone({ future: 'field' }),
  phone({ kind: 'watch' }),
  phone({ kind: 'tv' }),
  phone({ v: 2 }),
  phone({ v: '1' }),
  phone({ rounds: null }),
  phone({ rounds: [1, { seed: null }, { seed: VECTOR_SEED }] }),
  phone({ active: 4, gone: [1, 'r8'] }),
  '{"v":1,',
  '[]',
  '',
]

const done: ScoreOp = { ...good, id: '00000000000000dd', field: 'done', hole: 0, value: 1, over: [] }
const DROP_CASES: { held: ScoreOp[]; phoneOps: ScoreOp[] | null; gone: string[] }[] = [
  { held: [good], phoneOps: [good], gone: [] },
  { held: [good, done], phoneOps: [good], gone: [] },
  { held: [good, done], phoneOps: [done, good], gone: [] },
  { held: [good, done], phoneOps: null, gone: [] },
  { held: [good], phoneOps: null, gone: ['r1'] },
  { held: [], phoneOps: [], gone: [] },
]

export function buildVectors() {
  const numbers = VECTOR_SEED.holes.map((h) => h.holeNumber)
  return {
    note: 'Generated by src/domain/scoreVectors.ts. Do not edit by hand.',
    seed: VECTOR_SEED,
    ops: OP_CASES.map((input) => ({ input, output: parseOp(input, 'r1', numbers) })),
    seeds: SEED_CASES.map((input) => ({ input, output: parseSeed(input) })),
    messages: MESSAGE_CASES.map((input) => ({ input, output: parseMessage(input) })),
    drops: DROP_CASES.map((c) => ({
      ...c,
      output: watchMayDrop('r1', c.held, {
        v: 1,
        kind: 'phone',
        device: 'p-00000001',
        sentAt: 0,
        active: null,
        gone: c.gone,
        rounds: c.phoneOps ? [{ seed: VECTOR_SEED, ops: c.phoneOps }] : [],
      }),
    })),
    times: [
      { held: 5, now: 3 },
      { held: 5, now: 9 },
      { held: 4_102_444_800_000, now: 9 },
      { held: 5, now: 9_000_000_000_000 },
      { held: 5, now: -4 },
    ].map((c) => ({
      ...c,
      output: finishRound([{ ...good, t: c.held }], 'r1', {
        device: 'w-00000002',
        now: c.now,
        newId: () => 'ffffffffffffffff',
      })[0].t,
    })),
    merges: Array.from({ length: 60 }, (_, i) => mergeCase(i + 1)),
  }
}
