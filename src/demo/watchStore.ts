/** Stand-in for the watch's journal: same rules, kept in this browser. */
import { finishRound, enterScore, mergeOps, type OpContext, type ScoreEntry, type ScoreOp } from '@/domain/scoreOps'
import { parseMessage, watchMayDrop, type LinkRound, type RoundSeed } from '@/domain/watchLink'

const KEY = 'golftrax.demo.watch'
const DEVICE = 'w-00000001'

export interface WatchState {
  rounds: LinkRound[]
  active: string | null
}

export function loadWatch(): WatchState {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '') as WatchState
    if (Array.isArray(raw.rounds)) return raw
  } catch {
    /* nothing stored yet */
  }
  return { rounds: [], active: null }
}

export function saveWatch(s: WatchState): WatchState {
  try {
    localStorage.setItem(KEY, JSON.stringify(s))
  } catch {
    /* blocked storage: the demo still works until the page closes */
  }
  return s
}

export function wipeWatch() {
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* nothing to wipe */
  }
}

const ctx = (): OpContext => ({
  device: DEVICE,
  now: Date.now(),
  newId: () =>
    [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join(''),
})

function addOps(s: WatchState, id: string, make: (ops: ScoreOp[]) => ScoreOp[]): WatchState {
  return {
    ...s,
    rounds: s.rounds.map((r) => (r.seed.id === id ? { ...r, ops: mergeOps(r.ops, make(r.ops)) } : r)),
  }
}

export const enterOnWatch = (s: WatchState, id: string, hole: number, entry: ScoreEntry) =>
  addOps(s, id, (ops) => enterScore(ops, id, hole, entry, ctx()))

export const finishOnWatch = (s: WatchState, id: string) =>
  addOps(s, id, (ops) => finishRound(ops, id, ctx()))

export function receiveOnWatch(s: WatchState, text: string): WatchState {
  const m = parseMessage(text)
  if (!m || m === 'newer' || m.kind !== 'phone') return s
  let rounds = s.rounds.map((r) => {
    const theirs = m.rounds.find((x) => x.seed.id === r.seed.id)
    return theirs ? { ...r, ops: mergeOps(r.ops, theirs.ops) } : r
  })
  for (const r of m.rounds) {
    const over = r.ops.some((o) => o.field === 'done')
    if (!over && !rounds.some((x) => x.seed.id === r.seed.id)) rounds.push(r)
  }
  // The finished card stays up until another round starts.
  const showing = m.active ?? s.active
  rounds = rounds.filter(
    (r) =>
      (r.seed.id === showing && !m.gone.includes(r.seed.id)) || !watchMayDrop(r.seed.id, r.ops, m),
  )
  return { rounds, active: showing }
}

export const watchMessage = (s: WatchState) =>
  JSON.stringify({ v: 1, kind: 'watch', device: DEVICE, sentAt: Date.now(), rounds: s.rounds })

export function activeRound(s: WatchState): { seed: RoundSeed; ops: ScoreOp[] } | undefined {
  return s.rounds.find((r) => r.seed.id === s.active) ?? s.rounds[0]
}
