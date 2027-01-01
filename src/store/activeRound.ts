/**
 * Zustand store for the round currently open in the entry or summary screen.
 *
 * The copy held here is for snappy input only; IndexedDB stays the source of
 * truth. The store never writes the whole round back. Each edit is a patch to
 * individual holes, written through `scoreRepo`, which merges with whatever the
 * watch has added meanwhile. The copy in memory is always "the stored row, plus
 * the patches still being written", so changes made elsewhere (watch, save,
 * notes, restore, sync, another tab) are picked up, never overwritten.
 */
import { liveQuery, type Subscription } from 'dexie'
import { create } from 'zustand'
import { getRound, getRoundOps } from '@/db/roundsRepo'
import { pendingHolePatches, saveHolePatch } from '@/db/unsaved'
import { viewerId, viewerReady } from '@/db/visibleRounds'
import { onScoresChanged } from '@/db/scoreRepo'
import { applyHolePatches, computeTotals, type HolePatch } from '@/domain/round'
import { conflictsIn, type ScoreConflict } from '@/domain/scoreOps'
import type { HoleEntry, Round } from '@/db/types'

type LoadStatus = 'idle' | 'loading' | 'ready' | 'not-found'

interface ActiveRoundState {
  /** The round the store is following, set as soon as `load` is called. */
  roundId: string | null
  round: Round | null
  status: LoadStatus
  currentIndex: number
  /** Holes where phone and watch recorded different things. */
  conflicts: ScoreConflict[]
  /** Numbers of the holes whose last write failed: what was entered is NOT saved. */
  unsaved: number[]

  /** Load a round by id into the store and keep it in step with the database. */
  load: (id: string) => Promise<void>
  setCurrentIndex: (index: number) => void
  /** Merge a patch into the hole at `index`, re-derive GIR, and auto-save. */
  patchHole: (index: number, patch: Partial<HoleEntry>) => void
  clear: () => void
}

let subscription: Subscription | undefined
/** Counts edits made here, to tell whether a read in progress has been overtaken. */
let edits = 0

function withPatches(round: Round, patches: HolePatch[]): Round {
  if (patches.length === 0) return round
  const holes = applyHolePatches(round.holes, patches)
  const totals = computeTotals(holes)
  return { ...round, holes, totalScore: totals.totalScore, totalPar: totals.totalPar }
}

export const useActiveRound = create<ActiveRoundState>((set, get) => {
  let again = false
  let reading: Promise<void> | null = null

  /**
   * Bring the store up to date. Reads go one at a time, so an older one can never
   * land after a newer one.
   */
  function refresh(): Promise<void> {
    again = true
    reading ??= (async () => {
      try {
        while (again) {
          again = false
          await read()
        }
      } finally {
        reading = null
      }
    })()
    return reading
  }

  /** Re-read the round. The read is queued behind every write already issued. */
  async function read(): Promise<void> {
    const id = get().roundId
    if (id === null) return
    const before = edits
    const [stored, ops] = await Promise.all([getRound(id), getRoundOps(id)])
    const { roundId, status, currentIndex, round: shown } = get()
    // Another round, or an edit made since, which this read may predate.
    if (roundId !== id || edits !== before) {
      again = true
      return
    }
    if (!stored) {
      set({ status: 'not-found', round: null, conflicts: [] })
      return
    }
    const round = withPatches(stored, pendingHolePatches(id))
    const firstUnscored = round.holes.findIndex((h) => h.score === undefined)
    let index = Math.min(currentIndex, round.holes.length - 1)
    // On first load, resume at the first hole without a score, else the first.
    if (status === 'loading') index = Math.max(0, firstUnscored)
    else {
      // The watch has scored the hole on screen: follow it to the next open one,
      // unless the player had already started entering this hole here.
      const before = shown?.holes[index]
      const untouched =
        before && before.score === undefined && before.putts === undefined && before.fairwayHit === undefined
      if (untouched && round.holes[index]?.score !== undefined && firstUnscored !== -1) {
        index = firstUnscored
      }
    }
    set({ round, status: 'ready', conflicts: conflictsIn(ops), currentIndex: index })
  }
  onScoresChanged((id) => {
    if (id === get().roundId) void refresh()
  })

  let following = false
  /** Put the round away as soon as somebody else signs in, in this tab or another. */
  function followAccount(): void {
    if (following) return
    following = true
    const viewer = liveQuery(async () => {
      await viewerReady()
      return viewerId()
    })
    viewer.subscribe({
      next: () => {
        if (get().status === 'ready') void refresh()
      },
      error: (err) => console.error('Could not follow the account', err),
    })
  }

  return {
    roundId: null,
    round: null,
    status: 'idle',
    currentIndex: 0,
    conflicts: [],
    unsaved: [],

    load: async (id) => {
      followAccount()
      if (get().roundId !== id) {
        subscription?.unsubscribe()
        set({
          roundId: id,
          status: 'loading',
          round: null,
          currentIndex: 0,
          conflicts: [],
          unsaved: [],
        })
        // Notices writes from other tabs, restores and sync.
        subscription = liveQuery(() => getRound(id)).subscribe({
          // The emitted value may already be out of date, so read it afresh.
          next: () => void refresh(),
          error: (err) => console.error('Failed to watch the round', err),
        })
      }
      await refresh()
    },

    setCurrentIndex: (index) => {
      const round = get().round
      if (!round) return
      const clamped = Math.max(0, Math.min(index, round.holes.length - 1))
      set({ currentIndex: clamped })
    },

    patchHole: (index, patch) => {
      const round = get().round
      const hole = round?.holes[index]
      if (!round || !hole) return
      const change = { index, patch }
      const keys = Object.keys(patch) as (keyof HoleEntry)[]
      const before = Object.fromEntries(keys.map((k) => [k, hole[k]]))
      edits += 1
      set({ round: withPatches(round, [change]) })
      void saveHolePatch(round.id, change, before).then((saved) => {
        // A read begun before this write finished may not include it.
        edits += 1
        if (get().roundId !== round.id) return
        const others = get().unsaved.filter((n) => n !== hole.holeNumber)
        set({ unsaved: saved ? others : [...others, hole.holeNumber] })
        return refresh()
      })
    },

    clear: () => {
      subscription?.unsubscribe()
      subscription = undefined
      set({
        roundId: null,
        round: null,
        status: 'idle',
        currentIndex: 0,
        conflicts: [],
        unsaved: [],
      })
    },
  }
})
