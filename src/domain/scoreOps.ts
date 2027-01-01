/**
 * The score core shared by phone and watch (docs/MOBILE.md §2–§4).
 *
 * Every score entry is an immutable op; two devices merge by taking the union of
 * their ops, so lost, repeated, late or reordered messages cannot change the
 * outcome. What replaced what is decided by `over` (causality), never by a clock:
 * a watch that comes back from a flat battery with the wrong time can't silently
 * beat a score it never saw.
 *
 * REFERENCE IMPLEMENTATION. Kotlin (`android/scorecore`) and Swift
 * (`ios/ScoreCore`) port this file. `conformance/score-vectors.json` is generated
 * from it and all three test suites assert it — change a rule here and the
 * vectors, then the ports.
 *
 * Pure: no Dexie, network, clock or randomness (callers pass `now` and `newId`).
 */
import type { HoleEntry, Round } from '@/db/types'
import { computeTotals, deriveGir } from './round'

export type ScoreField = 'score' | 'putts' | 'fairway' | 'done'

export interface ScoreOp {
  id: string
  round: string
  /** Absolute hole number; 0 only for `done`. */
  hole: number
  field: ScoreField
  value: number | null
  t: number
  device: string
  /** Ids of every head for this hole+field when the op was written. */
  over: string[]
}

/** What one tap records. Omitted = untouched, null = clear. */
export interface ScoreEntry {
  score?: number | null
  putts?: number | null
  fairway?: 0 | 1 | null
}

export interface ScoreConflict {
  hole: number
  field: ScoreField
  /** Distinct head values, the one the card shows first. */
  values: (number | null)[]
  /** Device that wrote each of `values`. */
  devices: string[]
}

export interface OpContext {
  device: string
  now: number
  newId: () => string
}

const FIELDS: ScoreField[] = ['score', 'putts', 'fairway', 'done']
const RANGE: Record<ScoreField, [number, number]> = {
  score: [1, 30],
  putts: [0, 20],
  fairway: [0, 1],
  done: [1, 1],
}
/** 2100-01-01. Bounds `t` so one corrupt op can't leave no valid time after it. */
export const MAX_T = 4_102_444_800_000
const ID = /^(?:[0-9a-f]{16}|base-[0-9]{1,2}-(?:score|putts|fairway))$/
const DEVICE = /^(?:[pw]-[0-9a-f]{8}|base)$/

/** Return a clean copy of an op from outside, or null if it breaks any rule. */
export function parseOp(v: unknown, roundId: string, holeNumbers: number[]): ScoreOp | null {
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  if (typeof o.id !== 'string' || !ID.test(o.id)) return null
  if (o.round !== roundId) return null
  if (typeof o.device !== 'string' || !DEVICE.test(o.device)) return null
  if (!Number.isSafeInteger(o.t) || (o.t as number) < 0 || (o.t as number) > MAX_T) return null
  const field = o.field as ScoreField
  if (!FIELDS.includes(field)) return null
  if (field === 'done' ? o.hole !== 0 : !holeNumbers.includes(o.hole as number)) return null
  if (o.value === null) {
    if (field === 'done') return null
  } else {
    const [lo, hi] = RANGE[field]
    if (!Number.isSafeInteger(o.value)) return null
    if ((o.value as number) < lo || (o.value as number) > hi) return null
  }
  if (!Array.isArray(o.over) || !o.over.every((x) => typeof x === 'string' && ID.test(x))) return null
  return {
    id: o.id,
    round: roundId,
    hole: o.hole as number,
    field,
    value: o.value as number | null,
    t: o.t as number,
    device: o.device,
    over: [...(o.over as string[])],
  }
}

/** Union by id; the copy already held wins. Keeps `held`'s identity if nothing is new. */
export function mergeOps(held: ScoreOp[], incoming: ScoreOp[]): ScoreOp[] {
  const ids = new Set(held.map((o) => o.id))
  const fresh: ScoreOp[] = []
  for (const op of incoming) {
    if (ids.has(op.id)) continue
    ids.add(op.id)
    fresh.push(op)
  }
  return fresh.length === 0 ? held : [...held, ...fresh]
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Ascending by (t, device, id). */
export function compareOps(a: ScoreOp, b: ScoreOp): number {
  return a.t - b.t || compareStrings(a.device, b.device) || compareStrings(a.id, b.id)
}

/** Unreplaced ops for one hole+field, winner first. */
export function headsOf(ops: ScoreOp[], hole: number, field: ScoreField): ScoreOp[] {
  const mine = ops.filter((o) => o.hole === hole && o.field === field)
  const replaced = new Set(mine.flatMap((o) => o.over))
  return mine.filter((o) => !replaced.has(o.id)).sort((a, b) => compareOps(b, a))
}

/** The value the card shows, `null` if cleared, `undefined` if never entered. */
export function winnerOf(
  ops: ScoreOp[],
  hole: number,
  field: ScoreField,
): number | null | undefined {
  return headsOf(ops, hole, field)[0]?.value
}

export function isDone(ops: ScoreOp[]): boolean {
  return ops.some((o) => o.field === 'done')
}

/** Every hole+field where two devices recorded different things unseen by each other. */
export function conflictsIn(ops: ScoreOp[]): ScoreConflict[] {
  const out: ScoreConflict[] = []
  const holes = [...new Set(ops.map((o) => o.hole))].sort((a, b) => a - b)
  for (const hole of holes) {
    for (const field of FIELDS) {
      const values: (number | null)[] = []
      const devices: string[] = []
      for (const h of headsOf(ops, hole, field)) {
        if (values.includes(h.value)) continue
        values.push(h.value)
        devices.push(h.device)
      }
      if (values.length > 1) out.push({ hole, field, values, devices })
    }
  }
  return out
}

function nextTime(ops: ScoreOp[], now: number): number {
  return Math.min(MAX_T, ops.reduce((t, o) => Math.max(t, o.t + 1), Math.max(0, Math.floor(now))))
}

/**
 * Ops for one tap. A field already showing that value, undisputed, writes
 * nothing; a disputed one always writes, because choosing is how it is settled.
 */
export function enterScore(
  ops: ScoreOp[],
  round: string,
  hole: number,
  entry: ScoreEntry,
  ctx: OpContext,
): ScoreOp[] {
  const t = nextTime(ops, ctx.now)
  const out: ScoreOp[] = []
  for (const field of ['score', 'putts', 'fairway'] as const) {
    const value = entry[field]
    if (value === undefined) continue
    const heads = headsOf(ops, hole, field)
    if (heads.every((h) => h.value === value) && (heads.length > 0 || value === null)) continue
    out.push({
      id: ctx.newId(),
      round,
      hole,
      field,
      value,
      t,
      device: ctx.device,
      over: heads.map((h) => h.id).sort(compareStrings),
    })
  }
  return out
}

/** The op that finishes a round, or none if it is already finished. */
export function finishRound(ops: ScoreOp[], round: string, ctx: OpContext): ScoreOp[] {
  if (isDone(ops)) return []
  return [
    {
      id: ctx.newId(),
      round,
      hole: 0,
      field: 'done',
      value: 1,
      t: nextTime(ops, ctx.now),
      device: ctx.device,
      over: [],
    },
  ]
}

export function holeValue(
  h: Pick<HoleEntry, 'score' | 'putts' | 'fairwayHit'>,
  field: 'score' | 'putts' | 'fairway',
): number | null {
  if (field === 'fairway') return h.fairwayHit === undefined ? null : h.fairwayHit ? 1 : 0
  return h[field] ?? null
}

/** Ops explaining values on the card that no op accounts for (§4). Idempotent. */
export function explainRound(round: Round, ops: ScoreOp[], ctx: OpContext): ScoreOp[] {
  const numbers = round.holes.map((h) => h.holeNumber)
  const out: ScoreOp[] = []
  for (const h of round.holes) {
    for (const field of ['score', 'putts', 'fairway'] as const) {
      const shown = holeValue(h, field)
      const winner = winnerOf(ops, h.holeNumber, field)
      if (winner === undefined) {
        // A value an op could not legally carry (an old import) is left alone.
        const base = parseOp(
          {
            id: `base-${h.holeNumber}-${field}`,
            round: round.id,
            hole: h.holeNumber,
            field,
            value: shown,
            t: 0,
            device: 'base',
            over: [],
          },
          round.id,
          numbers,
        )
        if (shown !== null && base) out.push(base)
      } else if (winner !== shown) {
        const fix = enterScore(ops, round.id, h.holeNumber, { [field]: shown }, ctx)
        out.push(...fix.filter((o) => parseOp(o, round.id, numbers)))
      }
    }
  }
  return out
}

/**
 * Show `fresh` on the card, given `all` ops (including `fresh`). Only the
 * hole+fields that `fresh` names are written. Returns the same object when
 * nothing visible changed, so callers can skip marking the round dirty.
 */
export function applyOps(round: Round, all: ScoreOp[], fresh: ScoreOp[]): Round {
  let changed = false
  const holes = round.holes.map((h) => {
    const fields = new Set(fresh.filter((o) => o.hole === h.holeNumber).map((o) => o.field))
    if (fields.size === 0) return h
    const next: HoleEntry = { ...h }
    for (const field of ['score', 'putts', 'fairway'] as const) {
      if (!fields.has(field)) continue
      const winner = winnerOf(all, h.holeNumber, field) ?? null
      if (winner === holeValue(h, field)) continue
      changed = true
      if (field === 'fairway') next.fairwayHit = winner === null ? undefined : winner === 1
      else next[field] = winner ?? undefined
    }
    next.gir = deriveGir(next.par, next.score, next.putts)
    return next
  })
  const finishing = round.status === 'draft' && isDone(all)
  if (!changed && !finishing) return round
  const totals = computeTotals(holes)
  return {
    ...round,
    holes,
    status: finishing ? 'complete' : round.status,
    totalScore: totals.totalScore,
    totalPar: totals.totalPar,
  }
}
