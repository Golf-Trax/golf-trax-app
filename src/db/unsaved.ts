/**
 * Edits that have been made on screen but may not have committed yet.
 *
 * IndexedDB aborts unfinished transactions when a page unloads, so a refresh or
 * close right after a tap or keystroke could drop it. On `pagehide` anything
 * still outstanding is copied synchronously to localStorage, and replayed at the
 * next start by {@link recoverUnsaved}.
 *
 * The stash can outlive the moment it describes (another tab carries on, a
 * backup is restored), so each edit also records the value it replaced. A replay
 * only changes a value that is still one the edits started from or passed
 * through, and saving a value drops any older stashed edit of it.
 *
 * "Save round" is stashed at the tap itself, not on `pagehide`: an app killed
 * from the switcher may never get that event, and a tap is rare enough to pay
 * for a synchronous write.
 */
import { db } from './db'
import { accountReady, accountSettled } from './accountRepo'
import { finalizeRound, updateHolesInRound, updateRoundNotes } from './roundsRepo'
import { notifyScoresChanged } from './scoreRepo'
import { isShown, viewerReady, VIEWER_TABLES } from './visibleRounds'
import type { HoleEntry, Round } from './types'
import { asCopy } from '@/domain/restore'
import type { HolePatch } from '@/domain/round'

const STASH_KEY = 'golftrax.unsaved'

interface HoleEdit extends HolePatch {
  /** The patched fields as they were before this edit. */
  before?: Partial<HoleEntry>
}

interface Edits {
  holes?: HoleEdit[]
  notes?: string
  /** Values the stored notes may still hold, on the way to `notes`. */
  notesWas?: string[]
  /** How many note writes this backlog has issued. */
  writes?: number
  /** "Save round" was tapped and has not committed yet. */
  finalize?: boolean
}

/**
 * Note values kept besides the committed one. Writes commit in the order typed,
 * so only the few not yet reported back can be what is stored.
 */
const NOTES_HISTORY = 20

const bounded = (was: string[]): string[] =>
  was.length > NOTES_HISTORY + 1 ? [was[0], ...was.slice(-NOTES_HISTORY)] : was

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

const fieldsOf = (edit: HoleEdit) =>
  (Object.keys(edit.patch) as (keyof HoleEntry)[]).map((key) => ({
    key,
    id: `${edit.index}.${key}`,
  }))

/**
 * A value has just been saved, so an older stashed edit of it (left by a closed
 * tab) is out of date. Anything with a newer edit still outstanding is kept.
 */
function unstash(id: string, saved: HoleEdit[], savedNotes: boolean): void {
  if (typeof localStorage === 'undefined') return
  const stash = readStash()
  const entry = stash[id]
  if (!entry) return
  const outstanding = new Set(pendingHolePatches(id).flatMap(fieldsOf).map((f) => f.id))
  const done = new Set(
    saved.flatMap(fieldsOf).map((f) => f.id).filter((f) => !outstanding.has(f)),
  )
  entry.holes = entry.holes?.flatMap((edit) => {
    const kept = fieldsOf(edit).filter((f) => !done.has(f.id))
    if (kept.length === 0) return []
    const patch = Object.fromEntries(kept.map((f) => [f.key, edit.patch[f.key]]))
    return [{ ...edit, patch }]
  })
  if (savedNotes && pending.get(id)?.notes === undefined) {
    delete entry.notes
    delete entry.notesWas
  }
  prune(stash, id)
  writeStash(stash)
}

/** Forget a round's stash entry once it holds nothing. */
function prune(stash: Record<string, Edits>, id: string): void {
  const entry = stash[id]
  if (entry && !entry.holes?.length && entry.notes === undefined && !entry.finalize) {
    delete stash[id]
  }
}

/**
 * Run `write`, then keep a copy of a saved round as it was if it held a value the
 * golfer never saw: sync can swap another device's version in between the screen
 * reading the round and the tap landing (PHASE2.md §11.2).
 */
async function keepingUnseen(
  id: string,
  unseen: (row: Round) => boolean,
  write: () => Promise<unknown>,
): Promise<void> {
  // No wait once it is ready: writes then start in the order they were made.
  if (!accountSettled()) await viewerReady()
  // One transaction, so the read sees the row exactly as the write finds it.
  const row = await db.transaction('rw', [...VIEWER_TABLES, db.scoreOps], async () => {
    const found = await db.rounds.get(id)
    await write()
    return found
  })
  // Drafts never sync, so nothing is swapped underneath them.
  if (row?.status === 'complete' && !row.deletedAt && unseen(row)) {
    let copy = asCopy(row)
    await db.transaction('rw', db.rounds, async () => {
      while (await db.rounds.get(copy.id)) copy = asCopy(copy)
      await db.rounds.add(copy)
    })
    notifyScoresChanged(copy.id)
  }
}

/** Whether a field holds something none of `edits` started from or set. */
function holeUnseen(holes: HoleEntry[], edits: HoleEdit[]): boolean {
  const seen = new Map<string, unknown[]>()
  for (const edit of edits) {
    for (const { key, id } of fieldsOf(edit)) {
      const values = seen.get(id) ?? []
      values.push(edit.before?.[key] ?? null, edit.patch[key] ?? null)
      seen.set(id, values)
    }
  }
  return edits.some((edit) =>
    fieldsOf(edit).some(({ key, id }) => {
      const current = holes[edit.index]?.[key] ?? null
      return current !== null && !seen.get(id)!.includes(current)
    }),
  )
}

/**
 * Queue a hole edit and write it. Resolves false if it could not be saved: it is
 * then dropped, for the golfer to enter again. Retrying it behind their back
 * could replace a score the watch has recorded since.
 */
export function saveHolePatch(
  id: string,
  change: HolePatch,
  before: Partial<HoleEntry>,
): Promise<boolean> {
  const edits = pending.get(id) ?? {}
  const edit: HoleEdit = { ...change, before }
  const holes = [...(edits.holes ?? []), edit]
  pending.set(id, { ...edits, holes })
  const drop = () =>
    settle(id, (e) => {
      e.holes = e.holes?.filter((p) => p !== edit)
    })
  /** Writes commit in order, so this one also overtakes older edits of its fields. */
  const overtake = () => {
    const fields = new Set(fieldsOf(edit).map((f) => f.id))
    settle(id, (e) => {
      const at = e.holes?.indexOf(edit) ?? -1
      e.holes = e.holes?.filter(
        (p, i) => i > at || (p !== edit && !fieldsOf(p).every((f) => fields.has(f.id))),
      )
    })
  }
  return keepingUnseen(
    id,
    (row) => holeUnseen(row.holes, holes),
    () => updateHolesInRound(id, [edit]),
  ).then(
    () => {
      overtake()
      unstash(id, [edit], false)
      return true
    },
    async (err) => {
      await onFailure(id, err, drop)
      drop()
      return false
    },
  )
}

export function saveNotes(id: string, notes: string, before: string): void {
  const edits = pending.get(id)
  const fresh = edits?.notes === undefined
  const notesWas = fresh ? [before] : bounded([...(edits.notesWas ?? []), edits.notes!])
  const write = fresh ? 1 : (edits.writes ?? 0) + 1
  pending.set(id, { ...edits, notes, notesWas, writes: write })
  /** This write is done with; only the latest one empties the backlog. */
  const drop = () =>
    settle(id, (e) => {
      if (e.writes !== write) return
      delete e.notes
      delete e.notesWas
      delete e.writes
    })
  keepingUnseen(
    id,
    (row) => !!row.notes && row.notes !== notes && !notesWas.includes(row.notes),
    () => updateRoundNotes(id, notes),
  ).then(
    () => {
      // The row has held `notes`, so nothing typed before it is current any more.
      const now = pending.get(id)
      if (now?.writes !== undefined && now.writes > write) {
        const later = now.writes - write - 1
        const was = now.notesWas ?? []
        now.notesWas = [notes, ...was.slice(Math.max(0, was.length - later))]
      }
      drop()
      unstash(id, [], true)
    },
    (err) => onFailure(id, err, drop),
  )
}

function setFinalize(id: string, finalize: boolean): void {
  if (typeof localStorage === 'undefined') return
  const stash = readStash()
  stash[id] = { ...stash[id], finalize: finalize || undefined }
  prune(stash, id)
  writeStash(stash)
}

/** Closing or reloading aborts writes; that is not the save failing. */
let leaving = false

/**
 * Save a round as complete, so that closing the app before it commits only
 * delays it to the next start. A failure the golfer is told about is not retried
 * behind their back.
 */
export async function saveRoundFinal(id: string): Promise<void> {
  setFinalize(id, true)
  try {
    await finalizeRound(id)
  } catch (err) {
    if (!leaving) setFinalize(id, false)
    throw err
  }
  setFinalize(id, false)
}

function readStash(): Record<string, Edits> {
  try {
    return JSON.parse(localStorage.getItem(STASH_KEY) ?? '{}') as Record<string, Edits>
  } catch {
    return {}
  }
}

/** JSON drops `undefined`, which here means "cleared", so store it as null. */
const nulls = (fields: Partial<HoleEntry> = {}): Partial<HoleEntry> =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v ?? null]))

function writeStash(stash: Record<string, Edits>): void {
  for (const edits of Object.values(stash)) {
    edits.holes = edits.holes?.map((e) => ({
      index: e.index,
      patch: nulls(e.patch),
      before: nulls(e.before),
    }))
  }
  try {
    if (Object.keys(stash).length === 0) localStorage.removeItem(STASH_KEY)
    else localStorage.setItem(STASH_KEY, JSON.stringify(stash))
  } catch (err) {
    console.error('Failed to stash unsaved edits', err)
  }
}

/** Synchronously copy outstanding edits somewhere that survives the unload. */
export function stashUnsaved(): void {
  if (pending.size === 0) return
  const stash = readStash()
  for (const [id, edits] of pending) {
    const old = stash[id]
    const notesWas = [
      ...(old?.notesWas ?? []),
      ...(old?.notes === undefined ? [] : [old.notes]),
      ...(edits.notesWas ?? []),
    ]
    stash[id] = {
      holes: [...(old?.holes ?? []), ...(edits.holes ?? [])],
      notes: edits.notes ?? old?.notes,
      notesWas: [...new Set(notesWas)],
      finalize: old?.finalize,
    }
  }
  writeStash(stash)
}

/** The stashed hole edits that still apply to `holes`, one patch per value. */
function replayable(holes: HoleEntry[], edits: HoleEdit[]): HolePatch[] {
  const values = new Map<
    string,
    { index: number; key: keyof HoleEntry; seen: unknown[]; last: unknown }
  >()
  for (const edit of edits) {
    for (const { key, id } of fieldsOf(edit)) {
      const value = values.get(id) ?? { index: edit.index, key, seen: [], last: null }
      value.last = edit.patch[key] ?? null
      value.seen.push(edit.before?.[key] ?? null, value.last)
      values.set(id, value)
    }
  }
  return [...values.values()]
    .filter(({ index, key, seen, last }) => {
      const current = holes[index]?.[key] ?? null
      return current !== last && seen.includes(current)
    })
    .map(({ index, key, last }) => ({ index, patch: { [key]: last ?? undefined } }))
}

/** Write any edits the last session could not finish saving. */
export async function recoverUnsaved(): Promise<void> {
  if (typeof localStorage === 'undefined') return
  const stashed = Object.entries(readStash())
  if (stashed.length === 0) return
  await accountReady()
  const done: [string, Edits][] = []
  for (const entry of stashed) {
    const [id, { holes, notes, notesWas, finalize }] = entry
    try {
      const replayed = await db.transaction('rw', [...VIEWER_TABLES, db.scoreOps], async () => {
        const round = await db.rounds.get(id)
        if (!round || round.deletedAt) return true
        // Waiting here for another account: kept for when they are back.
        if (!(await isShown(round))) return false
        const patches = replayable(round.holes, holes ?? [])
        if (patches.length) await updateHolesInRound(id, patches)
        const current = round.notes ?? ''
        if (notes !== undefined && notes !== current && (notesWas ?? []).includes(current)) {
          await updateRoundNotes(id, notes)
        }
        return true
      })
      if (!replayed) continue
      // After the edits, so the saved round includes them.
      if (finalize) {
        const round = await db.rounds.get(id)
        if (round?.status === 'draft' && !round.deletedAt) await finalizeRound(id)
      }
      done.push(entry)
    } catch (err) {
      console.error('Failed to recover a round\u2019s unsaved edits', err)
    }
  }
  forget(done)
}

/**
 * Drop the entries just replayed. One that another tab has added to meanwhile is
 * kept whole for the next start; replaying an edit twice changes nothing.
 */
function forget(replayed: [string, Edits][]): void {
  const stash = readStash()
  for (const [id, edits] of replayed) {
    if (JSON.stringify(stash[id]) === JSON.stringify(edits)) delete stash[id]
  }
  writeStash(stash)
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    leaving = true
    stashUnsaved()
  })
  // Back from the back/forward cache: failures are real again.
  window.addEventListener('pageshow', () => (leaving = false))
}
