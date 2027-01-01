/**
 * Edits that have been made on screen but may not have committed yet.
 *
 * IndexedDB aborts unfinished transactions when a page unloads, so a refresh or
 * close right after a tap or keystroke could drop it. On `pagehide` anything
 * still outstanding is copied synchronously to localStorage, and replayed at the
 * next start by {@link recoverUnsaved}. Replaying is safe: every edit sets a
 * value, so applying it twice changes nothing.
 */
import { db } from './db'
import { updateHolesInRound, updateRoundNotes } from './roundsRepo'
import type { HolePatch } from '@/domain/round'

const STASH_KEY = 'golftrax.unsaved'

interface Edits {
  holes?: HolePatch[]
  notes?: string
}

/** Outstanding edits per round id, hole patches oldest first. */
const pending = new Map<string, Edits>()

export function pendingHolePatches(id: string): HolePatch[] {
  return pending.get(id)?.holes ?? []
}

/** Drop whatever `done` removes, forgetting the round once nothing is left. */
function settle(id: string, done: (edits: Edits) => void): void {
  const edits = pending.get(id)
  if (!edits) return
  done(edits)
  if (!edits.holes?.length && edits.notes === undefined) pending.delete(id)
}

async function onFailure(id: string, err: unknown, forget: () => void): Promise<void> {
  // A deleted round has nowhere to save to, and must not be recreated.
  if (!(await db.rounds.get(id))) forget()
  else console.error('Failed to save the round', err)
}

/**
 * Queue a hole edit and write it. Each write carries the whole backlog, so one
 * that failed is retried along with the next.
 */
export function saveHolePatch(id: string, change: HolePatch): void {
  const edits = pending.get(id) ?? {}
  const holes = [...(edits.holes ?? []), change]
  pending.set(id, { ...edits, holes })
  const drop = () =>
    settle(id, (e) => {
      e.holes = e.holes?.filter((p) => !holes.includes(p))
    })
  updateHolesInRound(id, holes).then(drop, (err) => onFailure(id, err, drop))
}

export function saveNotes(id: string, notes: string): void {
  pending.set(id, { ...pending.get(id), notes })
  const drop = () =>
    settle(id, (e) => {
      if (e.notes === notes) delete e.notes
    })
  updateRoundNotes(id, notes).then(drop, (err) => onFailure(id, err, drop))
}

function readStash(): Record<string, Edits> {
  try {
    return JSON.parse(localStorage.getItem(STASH_KEY) ?? '{}') as Record<string, Edits>
  } catch {
    return {}
  }
}

/** Synchronously copy outstanding edits somewhere that survives the unload. */
export function stashUnsaved(): void {
  if (pending.size === 0) return
  const stash = readStash()
  for (const [id, edits] of pending) {
    stash[id] = {
      holes: [...(stash[id]?.holes ?? []), ...(edits.holes ?? [])],
      notes: edits.notes ?? stash[id]?.notes,
    }
  }
  try {
    localStorage.setItem(STASH_KEY, JSON.stringify(stash))
  } catch (err) {
    console.error('Failed to stash unsaved edits', err)
  }
}

/** Write any edits the last session could not finish saving. */
export async function recoverUnsaved(): Promise<void> {
  if (typeof localStorage === 'undefined') return
  const stashed = Object.entries(readStash())
  if (stashed.length === 0) return
  for (const [id, { holes, notes }] of stashed) {
    if (!(await db.rounds.get(id))) continue
    if (holes?.length) await updateHolesInRound(id, holes)
    if (notes !== undefined) await updateRoundNotes(id, notes)
  }
  localStorage.removeItem(STASH_KEY)
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', stashUnsaved)
