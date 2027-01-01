import { useState } from 'react'
import { PUTTS, possible, tapRows, type PuttWindow, type ScoreWindow, type TapCell } from '@/domain/oneTap'
import { fairwayApplies } from '@/domain/round'
import type { HoleEntry } from '@/db/types'

interface OneTapGridProps {
  hole: HoleEntry
  onRecord: (cell: TapCell) => void
}

/**
 * A whole hole in one tap: row = score, column = putts, side = fairway. Every
 * cell states what it records, so nothing is ever assumed on the player's behalf.
 * Mount with a `key` per hole so each starts on the usual scores.
 */
export function OneTapGrid({ hole, onRecord }: OneTapGridProps) {
  const [scores, setScores] = useState<ScoreWindow>('usual')
  const [putts, setPutts] = useState<PuttWindow>('usual')
  const rows = tapRows(hole.par, scores, putts)
  const sides = fairwayApplies(hole.par) ? ['Fairway hit', 'Fairway missed'] : ['Putts']
  const columns = { gridTemplateColumns: `2.9rem repeat(${sides.length * 3}, minmax(0, 1fr))` }

  return (
    <div className="-mx-2">
      <div className="grid gap-1 text-center text-xs font-semibold" style={columns} aria-hidden>
        <span />
        {sides.map((s, i) => (
          <span
            key={s}
            className={`col-span-3 rounded-t-lg py-1 ${i === 0 ? 'bg-fairway-100 text-fairway-900' : 'bg-amber-100 text-amber-900'}`}
          >
            {s}
          </span>
        ))}
        <span className="self-center text-left font-medium text-slate-500">{sides.length > 1 ? 'Putts' : ''}</span>
        {sides.flatMap((s) =>
          PUTTS[putts].map((p) => (
            <span key={s + p} className="text-slate-500">
              {p === 5 ? '5+' : p}
            </span>
          )),
        )}
      </div>

      <div className="mt-1 space-y-1" role="group" aria-label={`Record hole ${hole.holeNumber}`}>
        {rows.map((row) => (
          <div key={row.score} className="grid gap-1" style={columns}>
            <span aria-hidden className="flex flex-col justify-center leading-none">
              <span
                className={`text-2xl font-bold tabular-nums ${hole.score === row.score ? 'text-fairway-700' : 'text-slate-900'}`}
              >
                {row.score}
              </span>
              <span className="mt-0.5 text-[0.7rem] text-slate-500">{row.name}</span>
            </span>
            {row.cells.map((c) => {
              const active =
                hole.score === c.score && hole.putts === c.putts && hole.fairwayHit === c.fairwayHit
              const missed = c.fairwayHit === false
              return (
                <button
                  key={c.label}
                  type="button"
                  aria-label={c.label}
                  aria-pressed={active}
                  disabled={!possible(c.score, c.putts)}
                  onClick={() => onRecord(c)}
                  className={[
                    'h-12 rounded-lg border text-lg font-semibold tabular-nums disabled:opacity-25',
                    active
                      ? missed
                        ? 'border-amber-600 bg-amber-500 text-slate-900'
                        : 'border-fairway-800 bg-fairway-700 text-white'
                      : missed
                        ? 'border-amber-200 bg-amber-50 text-amber-900 active:bg-amber-300'
                        : 'border-fairway-200 bg-fairway-50 text-fairway-900 active:bg-fairway-300',
                  ].join(' ')}
                >
                  {c.putts === 5 ? '5+' : c.putts}
                </button>
              )
            })}
          </div>
        ))}
      </div>

      <div className="mt-2 flex gap-2">
        {(['lower', 'higher'] as const).map((w) => (
          <Toggle key={w} on={scores === w} onClick={() => setScores(scores === w ? 'usual' : w)}>
            {w === 'lower' ? 'Lower score' : 'Higher score'}
          </Toggle>
        ))}
        <Toggle
          on={putts === 'unusual'}
          onClick={() => setPutts(putts === 'usual' ? 'unusual' : 'usual')}
        >
          0 or 4+ putts
        </Toggle>
      </div>
    </div>
  )
}

function Toggle({ on, onClick, children }: { on: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`h-11 flex-1 rounded-lg border px-1 text-sm font-medium ${on ? 'border-slate-700 bg-slate-700 text-white' : 'border-slate-300 bg-white text-slate-700'}`}
    >
      {children}
    </button>
  )
}
