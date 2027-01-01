import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useActiveRound } from '@/store/activeRound'
import { Numpad } from './Numpad'
import { HoleExtras } from './HoleExtras'
import { OneTapGrid } from './OneTapGrid'
import { ConflictNotice } from './ConflictNotice'
import { readEntryMode, writeEntryMode, type EntryMode } from './entryMode'
import { ChevronLeftIcon, ChevronRightIcon, SpinnerIcon } from '@/components/icons'
import { ROUND_LENGTH_LABEL, computeTotals } from '@/domain/round'
import { cellLabel, type TapCell } from '@/domain/oneTap'
import type { HoleEntry } from '@/db/types'

/** The last one-tap entry, so a mis-tap costs one tap to take back. */
interface LastTap {
  index: number
  holeNumber: number
  label: string
  before: Pick<HoleEntry, 'score' | 'putts' | 'fairwayHit'>
}

/**
 * Round Entry (Milestone 3) — the core on-course flow. Full-screen, hole by
 * hole: one-tap grid or numpad with optional fairway/putts, auto GIR, and
 * prev/next navigation. Every change auto-saves the draft.
 */
export function RoundEntryPage() {
  const navigate = useNavigate()
  const { roundId } = useParams<{ roundId: string }>()
  const {
    roundId: loadedId,
    round,
    status,
    currentIndex,
    conflicts,
    unsaved,
    load,
    setCurrentIndex,
    patchHole,
  } = useActiveRound()
  const [mode, setMode] = useState<EntryMode>(readEntryMode)
  const [last, setLast] = useState<LastTap | null>(null)

  useEffect(() => {
    if (roundId) void load(roundId)
  }, [roundId, load])

  // Until `load` has switched over, the store may still hold another round; never
  // show it, or a tap would score the wrong one.
  if (loadedId !== roundId || status === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center gap-2 text-slate-500">
        <SpinnerIcon className="h-6 w-6" aria-hidden />
        <span className="text-sm">Loading round…</span>
      </div>
    )
  }

  if (status === 'not-found' || !round) {
    return (
      <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 px-4 text-center">
        <p className="text-slate-600">That round could not be found.</p>
        <button
          type="button"
          onClick={() => navigate('/')}
          className="rounded-xl bg-fairway-700 px-4 py-2 font-semibold text-white"
        >
          Go home
        </button>
      </div>
    )
  }

  const holes = round.holes
  const hole = holes[currentIndex]
  const totals = computeTotals(holes)
  const isFirst = currentIndex === 0
  const isLast = currentIndex === holes.length - 1
  const vsParLabel = totals.vsPar === 0 ? 'E' : totals.vsPar > 0 ? `+${totals.vsPar}` : `${totals.vsPar}`
  const scoredLabel =
    totals.holesEntered > 0 ? `${vsParLabel} · thru ${totals.holesEntered}` : 'No scores yet'

  function switchMode() {
    const next = mode === 'one-tap' ? 'keypad' : 'one-tap'
    writeEntryMode(next)
    setMode(next)
    setLast(null)
  }

  function record({ score, putts, fairwayHit }: TapCell) {
    setLast({
      index: currentIndex,
      holeNumber: hole.holeNumber,
      label: cellLabel(score, putts, fairwayHit),
      before: { score: hole.score, putts: hole.putts, fairwayHit: hole.fairwayHit },
    })
    patchHole(currentIndex, { score, putts, fairwayHit })
    setCurrentIndex(currentIndex + 1)
  }

  function undo() {
    if (!last) return
    patchHole(last.index, last.before)
    setCurrentIndex(last.index)
    setLast(null)
  }

  const navHeight = mode === 'keypad' ? 'py-3' : 'h-11'

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col px-4">
      {/* Header */}
      <header className="pt-safe sticky top-0 z-10 -mx-4 bg-slate-50/95 px-4 pb-2 pt-3 backdrop-blur">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => navigate('/')}
            aria-label="Save & exit"
            className="-ml-2 rounded-full p-2 text-slate-500 hover:bg-slate-100"
          >
            <ChevronLeftIcon className="h-6 w-6" aria-hidden />
          </button>
          <div className="min-w-0 flex-1 text-center">
            <h1 className="truncate text-sm font-semibold text-slate-900">{round.courseName}</h1>
            <p className="truncate text-xs text-slate-500">
              {round.teeName} · {ROUND_LENGTH_LABEL[round.roundLength]}
            </p>
          </div>
          <button
            type="button"
            onClick={() => navigate(`/round/${round.id}/summary`)}
            className="rounded-lg bg-fairway-700 px-3 py-1.5 text-sm font-semibold text-white active:bg-fairway-800"
          >
            Finish
          </button>
        </div>
        <div className="mt-2 flex items-center justify-between text-xs font-medium text-slate-500">
          <span aria-live="polite" aria-atomic="true">
            Hole {hole.holeNumber} · {currentIndex + 1} of {holes.length}
          </span>
          <span className="tabular-nums">{scoredLabel}</span>
        </div>
        {unsaved.length > 0 && (
          <p role="alert" className="mt-2 rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white">
            {unsaved.length === 1 ? `Hole ${unsaved[0]} was` : `Holes ${unsaved.join(', ')} were`} not saved.
            Enter {unsaved.length === 1 ? 'it' : 'them'} again.
          </p>
        )}
      </header>

      {/* Hole context. One line in one-tap mode, so all its rows fit on a small phone. */}
      {mode === 'keypad' && (
      <div className="mt-3 flex items-center justify-between rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
        <div>
          <p className="text-xs uppercase tracking-wide text-slate-500">Hole</p>
          <p className="text-2xl font-bold tabular-nums text-slate-900">{hole.holeNumber}</p>
        </div>
        <Stat label="Par" value={hole.par} />
        <Stat label="Yards" value={hole.yardage.toLocaleString()} />
        <Stat label="S.I." value={hole.handicap} />
      </div>
      )}

      <ConflictNotice roundId={round.id} conflicts={conflicts} />

      <div className={`flex items-center justify-between ${mode === 'keypad' ? 'mt-2' : ''}`}>
        {mode === 'one-tap' ? (
          <p className="flex items-baseline gap-3 text-sm tabular-nums text-slate-500">
            <span className="text-xl font-bold text-slate-900">Par {hole.par}</span>
            <span>{hole.yardage.toLocaleString()} yards</span>
            <span>S.I. {hole.handicap}</span>
          </p>
        ) : (
          <p className="text-sm text-slate-500">Enter the score</p>
        )}
        <button
          type="button"
          onClick={switchMode}
          className="-mr-2 h-11 px-2 text-sm font-semibold text-fairway-700"
        >
          {mode === 'one-tap' ? 'Keypad' : 'One-tap'}
        </button>
      </div>

      {mode === 'one-tap' ? (
        <OneTapGrid key={currentIndex} hole={hole} onRecord={record} />
      ) : (
        <>
          <Numpad
            key={currentIndex}
            value={hole.score}
            par={hole.par}
            onChange={(score) => patchHole(currentIndex, { score })}
          />
          <div className="mt-5">
            <HoleExtras hole={hole} onChange={(patch) => patchHole(currentIndex, patch)} />
          </div>
        </>
      )}

      {/* Navigation */}
      <div className="mt-auto" />
      <div className="pb-safe sticky bottom-0 -mx-4 mt-4 bg-slate-50/95 px-4 pt-2 backdrop-blur">
      {mode === 'one-tap' && !last && (
        <p className="mb-1 flex h-11 items-center justify-center text-sm text-slate-500">
          Tap your putts in the row for your score.
        </p>
      )}
      {last && (
        <div
          role="status"
          className="mb-1 flex items-center justify-between rounded-xl bg-slate-900 pl-4 text-sm text-white"
        >
          <span>
            Hole {last.holeNumber}: {last.label}
          </span>
          <button type="button" onClick={undo} className="h-11 px-4 font-semibold text-fairway-300">
            Undo
          </button>
        </div>
      )}
      <nav aria-label="Hole navigation" className={`flex gap-3 ${mode === 'keypad' ? 'pb-3' : 'pb-2'}`}>
        <button
          type="button"
          onClick={() => setCurrentIndex(currentIndex - 1)}
          disabled={isFirst}
          className={`flex flex-1 items-center justify-center gap-1 rounded-xl border border-slate-300 bg-white ${navHeight} font-semibold text-slate-700 shadow-sm disabled:opacity-40`}
        >
          <ChevronLeftIcon className="h-5 w-5" aria-hidden />
          Prev
        </button>
        {isLast ? (
          <button
            type="button"
            onClick={() => navigate(`/round/${round.id}/summary`)}
            className={`flex flex-[1.4] items-center justify-center gap-1 rounded-xl bg-fairway-700 ${navHeight} font-semibold text-white shadow-sm active:bg-fairway-800`}
          >
            Review &amp; Finish
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setCurrentIndex(currentIndex + 1)}
            className={`flex flex-1 items-center justify-center gap-1 rounded-xl border border-slate-300 bg-white ${navHeight} font-semibold text-slate-700 shadow-sm`}
          >
            Next
            <ChevronRightIcon className="h-5 w-5" aria-hidden />
          </button>
        )}
      </nav>
      </div>
    </main>
  )
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="text-center">
      <p className="text-xs uppercase tracking-wide text-slate-500">{label}</p>
      <p className="text-lg font-semibold tabular-nums text-slate-800">{value}</p>
    </div>
  )
}
