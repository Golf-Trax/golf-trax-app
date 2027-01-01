/**
 * Zustand store for the round currently being entered. Input shows instantly
 * from memory and is written to IndexedDB through `scoreRepo`, which merges with
 * whatever the watch has added meanwhile; the stored result then flows back in.
 */
import { liveQuery } from 'dexie'
import { create } from 'zustand'
import { getRound, getRoundOps } from '@/db/roundsRepo'
import { viewerId, viewerReady } from '@/db/visibleRounds'
import { enterHoleScore, entryFromPatch, onScoresChanged } from '@/db/scoreRepo'
import { deriveGir, computeTotals } from '@/domain/round'
import { conflictsIn, type ScoreConflict } from '@/domain/scoreOps'
import type { HoleEntry, Round } from '@/db/types'

type LoadStatus = 'idle' | 'loading' | 'ready' | 'not-found'

interface ActiveRoundState {
  round: Round | null
  status: LoadStatus
  currentIndex: number
  /** Holes where phone and watch recorded different things. */
  conflicts: ScoreConflict[]
  /** Numbers of the holes whose last write failed: what they show is NOT saved. */
  unsaved: number[]

  /** Load a round by id into the store (no-op if already loaded). */
  load: (id: string) => Promise<void>
  setCurrentIndex: (index: number) => void
  /** Merge a patch into the hole at `index`, re-derive GIR, and auto-save. */
  patchHole: (index: number, patch: Partial<HoleEntry>) => void
  clear: () => void
}

/** Writes not yet on disk. While any remain, memory is ahead of the database. */
let pending = 0

export const useActiveRound = create<ActiveRoundState>((set, get) => {
  /** Take the stored round as truth, unless newer taps are still being written. */
  async function refresh(id: string): Promise<void> {
    if (pending > 0 || get().round?.id !== id) return
    const [round, ops] = await Promise.all([getRound(id), getRoundOps(id)])
    if (pending > 0 || get().round?.id !== id) return
    if (!round) {
      set({ round: null, status: 'not-found', conflicts: [] })
      return
    }
    // The watch has scored the hole on screen: follow it to the next open one,
    // unless the player had already started entering this hole here.
    const { round: shown, currentIndex } = get()
    const before = shown?.holes[currentIndex]
    const untouched =
      before && before.score === undefined && before.putts === undefined && before.fairwayHit === undefined
    const next = round.holes.findIndex((h) => h.score === undefined)
    const follow = untouched && round.holes[currentIndex]?.score !== undefined && next !== -1
    set({ round, conflicts: conflictsIn(ops), currentIndex: follow ? next : currentIndex })
  }
  onScoresChanged((id) => void refresh(id))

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
        const id = get().round?.id
        if (id) void refresh(id)
      },
      error: (err) => console.error('Could not follow the account', err),
    })
  }

  return {
    round: null,
    status: 'idle',
    currentIndex: 0,
    conflicts: [],
    unsaved: [],

    load: async (id) => {
      followAccount()
      const current = get().round
      if (current?.id === id && get().status === 'ready') return refresh(id)
      set({ status: 'loading', round: null, currentIndex: 0, conflicts: [], unsaved: [] })
      const [round, ops] = await Promise.all([getRound(id), getRoundOps(id)])
      if (!round) {
        set({ status: 'not-found', round: null })
        return
      }
      // Resume at the first hole without a score, else the first hole.
      const firstUnscored = round.holes.findIndex((h) => h.score === undefined)
      set({
        round,
        status: 'ready',
        currentIndex: firstUnscored === -1 ? 0 : firstUnscored,
        conflicts: conflictsIn(ops),
      })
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
      const merged: HoleEntry = { ...hole, ...patch }
      // GIR is always kept consistent with score+putts.
      merged.gir = deriveGir(merged.par, merged.score, merged.putts)
      const holes = round.holes.map((h, i) => (i === index ? merged : h))
      const totals = computeTotals(holes)
      set({
        round: { ...round, holes, totalScore: totals.totalScore, totalPar: totals.totalPar },
      })
      const others = () => get().unsaved.filter((n) => n !== hole.holeNumber)
      pending += 1
      enterHoleScore(round.id, hole.holeNumber, entryFromPatch(patch))
        .then(
          () => get().round?.id === round.id && set({ unsaved: others() }),
          (err) => {
            console.error('Failed to save score', err)
            if (get().round?.id === round.id) set({ unsaved: [...others(), hole.holeNumber] })
          },
        )
        .finally(() => {
          pending -= 1
          void refresh(round.id)
        })
    },

    clear: () =>
      set({ round: null, status: 'idle', currentIndex: 0, conflicts: [], unsaved: [] }),
  }
})
