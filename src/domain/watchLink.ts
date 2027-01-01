/**
 * The phone⇄watch messages (docs/MOBILE.md §5). Pure: building and validating
 * only. Each side always sends everything it holds, so the latest message from
 * each is enough and every earlier one may be lost.
 */
import type { Gender, Round, RoundLength } from '@/db/types'
import { computeTotals, holeFacts } from './round'
import { parseOp, type ScoreOp } from './scoreOps'

export const LINK_VERSION = 1
const DAY = 86_400_000
export const DRAFT_WINDOW_MS = 2 * DAY
export const FINISHED_WINDOW_MS = 7 * DAY
export const GONE_WINDOW_MS = 30 * DAY

/** Everything needed to start or rebuild a round: the card without its scores. */
export interface RoundSeed {
  id: string
  courseId: string
  courseName: string
  clubName: string
  gender: Gender
  teeName: string
  roundLength: RoundLength
  date: string
  holes: { holeNumber: number; par: number; handicap: number; yardage: number }[]
}

export interface LinkRound {
  seed: RoundSeed
  ops: ScoreOp[]
}

export interface PhoneMessage {
  v: 1
  kind: 'phone'
  device: string
  sentAt: number
  active: string | null
  rounds: LinkRound[]
  gone: string[]
}

export interface WatchMessage {
  v: 1
  kind: 'watch'
  device: string
  sentAt: number
  rounds: LinkRound[]
}

export function seedOf(r: Round): RoundSeed {
  return {
    id: r.id,
    courseId: r.courseId,
    courseName: r.courseName,
    clubName: r.clubName,
    gender: r.gender,
    teeName: r.teeName,
    roundLength: r.roundLength,
    date: r.date,
    // Rounds started before stand-ins were filled in may still lack some.
    holes: r.holes.map((h) => ({ holeNumber: h.holeNumber, ...holeFacts(h, h.holeNumber - 1) })),
  }
}

/** A round with no scores yet, rebuilt from a seed. */
export function roundFromSeed(seed: RoundSeed, nowIso: string): Round {
  const holes = seed.holes.map((h) => ({ ...h }))
  const totals = computeTotals(holes)
  return {
    ...seed,
    holes,
    status: 'draft',
    totalScore: totals.totalScore,
    totalPar: totals.totalPar,
    updatedAt: nowIso,
    dirty: 1,
    owner: 'local',
  }
}

/** Whether the phone should be telling the watch about this round. */
export function isLive(r: Round, now: number): boolean {
  if (r.deletedAt) return false
  const age = now - Date.parse(r.updatedAt)
  return age < (r.status === 'draft' ? DRAFT_WINDOW_MS : FINISHED_WINDOW_MS)
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export function parseSeed(v: unknown): RoundSeed | null {
  if (!isObject(v)) return null
  for (const k of ['id', 'courseId', 'courseName', 'clubName', 'teeName', 'date'] as const) {
    if (typeof v[k] !== 'string') return null
  }
  if (v.id === '' || v.courseId === '') return null
  if (v.gender !== 'male' && v.gender !== 'female') return null
  if (v.roundLength !== 'front9' && v.roundLength !== 'back9' && v.roundLength !== '18') return null
  if (!Array.isArray(v.holes) || v.holes.length === 0 || v.holes.length > 18) return null
  const holes: RoundSeed['holes'] = []
  for (const h of v.holes) {
    if (!isObject(h)) return null
    const { holeNumber, par, handicap, yardage } = h
    if (![holeNumber, par, handicap, yardage].every((n) => Number.isFinite(n))) return null
    if (!Number.isInteger(holeNumber) || (holeNumber as number) < 1 || (holeNumber as number) > 18) {
      return null
    }
    if (holes.some((x) => x.holeNumber === holeNumber)) return null
    holes.push({
      holeNumber: holeNumber as number,
      par: par as number,
      handicap: handicap as number,
      yardage: yardage as number,
    })
  }
  return {
    id: v.id as string,
    courseId: v.courseId as string,
    courseName: v.courseName as string,
    clubName: v.clubName as string,
    gender: v.gender,
    teeName: v.teeName as string,
    roundLength: v.roundLength,
    date: v.date as string,
    holes,
  }
}

/**
 * Read a message from the other device. Bad rounds and bad ops are dropped one
 * by one; the rest is still used. Returns:
 *  - a message;
 *  - `'newer'` for a version this build doesn't know — the caller keeps the raw
 *    text so an updated app can read it later;
 *  - null for anything that isn't a message at all.
 */
export function parseMessage(text: string): PhoneMessage | WatchMessage | 'newer' | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(raw)) return null
  if (raw.v !== LINK_VERSION) return typeof raw.v === 'number' ? 'newer' : null
  if (typeof raw.device !== 'string' || !Array.isArray(raw.rounds)) return null
  const rounds: LinkRound[] = []
  for (const r of raw.rounds) {
    if (!isObject(r)) continue
    const seed = parseSeed(r.seed)
    if (!seed) continue
    const numbers = seed.holes.map((h) => h.holeNumber)
    const ops = (Array.isArray(r.ops) ? r.ops : [])
      .map((o) => parseOp(o, seed.id, numbers))
      .filter((o): o is ScoreOp => o !== null)
    rounds.push({ seed, ops })
  }
  const base = {
    v: LINK_VERSION as 1,
    device: raw.device,
    sentAt: typeof raw.sentAt === 'number' ? raw.sentAt : 0,
    rounds,
  }
  if (raw.kind === 'watch') return { ...base, kind: 'watch' }
  if (raw.kind !== 'phone') return null
  return {
    ...base,
    kind: 'phone',
    active: typeof raw.active === 'string' ? raw.active : null,
    gone: Array.isArray(raw.gone) ? raw.gone.filter((g): g is string => typeof g === 'string') : [],
  }
}

/** §5: when the watch may let go of a round it holds. */
export function watchMayDrop(
  roundId: string,
  held: ScoreOp[],
  phone: PhoneMessage,
): boolean {
  if (phone.gone.includes(roundId)) return true
  if (!held.some((o) => o.field === 'done')) return false
  const theirs = phone.rounds.find((r) => r.seed.id === roundId)
  if (!theirs) return false
  const ids = new Set(theirs.ops.map((o) => o.id))
  return held.every((o) => ids.has(o.id))
}
