/**
 * Zustand store for the round currently open in the entry or summary screen.
 *
 * The copy held here is for snappy input only; IndexedDB stays the source of
 * truth. The store never writes the whole round back. Each edit is a patch to
 * individual holes, applied to whatever the row holds now, and the copy in
 * memory is always "the stored row, plus the patches still being written". So
 * changes made elsewhere (save, notes, restore, sync, another tab) are picked
 * up, never overwritten.
 */
import { liveQuery, type Subscription } from 'dexie'
import { create } from 'zustand'
import { db } from '@/db/db'
import { getRound } from '@/db/roundsRepo'
import { pendingHolePatches, saveHolePatch } from '@/db/unsaved'
import { applyHolePatches, computeTotals, type HolePatch } from '@/domain/round'
import type { HoleEntry, Round } from '@/db/types'

type LoadStatus = 'idle' | 'loading' | 'ready' | 'not-found'

interface ActiveRoundState {
  /** The round the store is following, set as soon as `load` is called. */
  roundId: string | null
  round: Round | null
  status: LoadStatus
  /** Where a round removed as a duplicate went (PHASE2.md §11.14). */
  movedTo: string | null
  currentIndex: number

  /** Load a round by id into the store and keep it in step with the database. */
  load: (id: string) => Promise<void>
  setCurrentIndex: (index: number) => void
  /** Merge a patch into the hole at `index`, re-derive GIR, and auto-save. */
  patchHole: (index: number, patch: Partial<HoleEntry>) => void
  clear: () => void
}

let subscription: Subscription | undefined

function withPatches(round: Round, patches: HolePatch[]): Round {
  if (patches.length === 0) return round
  const holes = applyHolePatches(round.holes, patches)
  const totals = computeTotals(holes)
  return { ...round, holes, totalScore: totals.totalScore, totalPar: totals.totalPar }
}

export const useActiveRound = create<ActiveRoundState>((set, get) => {
  /** Re-read the row. The read is queued behind every write already issued. */
  async function refresh(id: string): Promise<void> {
    const stored = await getRound(id)
    const { roundId, status, currentIndex } = get()
    if (roundId !== id) return
    if (!stored) {
      const movedTo = (await db.rounds.get(id))?.deduped ?? null
      if (get().roundId === id) set({ status: 'not-found', round: null, movedTo })
      return
    }
    const round = withPatches(stored, pendingHolePatches(id))
    // On first load, resume at the first hole without a score, else the first.
    const firstUnscored = round.holes.findIndex((h) => h.score === undefined)
    const index =
      status === 'loading'
        ? Math.max(0, firstUnscored)
        : Math.min(currentIndex, round.holes.length - 1)
    set({ round, status: 'ready', movedTo: null, currentIndex: index })
  }

  return {
    roundId: null,
    round: null,
    status: 'idle',
    movedTo: null,
    currentIndex: 0,

    load: async (id) => {
      if (get().roundId !== id) {
        subscription?.unsubscribe()
        set({ roundId: id, status: 'loading', round: null, movedTo: null, currentIndex: 0 })
        subscription = liveQuery(() => db.rounds.get(id)).subscribe({
          // The emitted value may already be out of date, so read it afresh.
          next: () => void refresh(id),
          error: (err) => console.error('Failed to watch the round', err),
        })
      }
      await refresh(id)
    },

    setCurrentIndex: (index) => {
      const round = get().round
      if (!round) return
      const clamped = Math.max(0, Math.min(index, round.holes.length - 1))
      set({ currentIndex: clamped })
    },

    patchHole: (index, patch) => {
      const round = get().round
      if (!round) return
      const change = { index, patch }
      const keys = Object.keys(patch) as (keyof HoleEntry)[]
      const before = Object.fromEntries(keys.map((k) => [k, round.holes[index]?.[k]]))
      set({ round: withPatches(round, [change]) })
      saveHolePatch(round.id, change, before)
    },

    clear: () => {
      subscription?.unsubscribe()
      subscription = undefined
      set({ roundId: null, round: null, status: 'idle', movedTo: null, currentIndex: 0 })
    },
  }
})
