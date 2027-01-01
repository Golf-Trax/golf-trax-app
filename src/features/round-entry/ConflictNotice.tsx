import { enterHoleScore } from '@/db/scoreRepo'
import type { ScoreConflict } from '@/domain/scoreOps'

const FIELD = { score: 'score', putts: 'putts', fairway: 'fairway', done: 'finish' }

function spoken(field: ScoreConflict['field'], value: number | null): string {
  if (value === null) return 'blank'
  if (field === 'fairway') return value === 1 ? 'hit' : 'missed'
  return String(value)
}

const who = (device: string) => (device.startsWith('w-') ? 'Watch' : 'Phone')

/** "Watch said 5, phone said 4" — the watch first, whichever the card shows. */
function whoSaidWhat(c: ScoreConflict): string {
  const said = c.values.map((v, i) => `${who(c.devices[i])} said ${spoken(c.field, v)}`)
  const [first, ...rest] = said.sort((a, b) => Number(b.startsWith('Watch')) - Number(a.startsWith('Watch')))
  return [first, ...rest.map((s) => s[0].toLowerCase() + s.slice(1))].join(', ')
}

/**
 * Phone and watch recorded different things for the same hole while apart. Both
 * are kept; the card shows the later one until the player picks.
 */
export function ConflictNotice({ roundId, conflicts }: { roundId: string; conflicts: ScoreConflict[] }) {
  if (conflicts.length === 0) return null
  return (
    <section
      aria-label="Scores to check"
      className="mt-3 space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-3"
    >
      {conflicts.map((c) => (
        <div key={`${c.hole}-${c.field}`}>
          <p className="text-sm font-semibold text-amber-900">
            Hole {c.hole} {FIELD[c.field]}: {whoSaidWhat(c)}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {c.values.map((v, i) => (
              <button
                key={String(v)}
                type="button"
                onClick={() =>
                  void enterHoleScore(roundId, c.hole, { [c.field]: v }).catch((err) =>
                    console.error('Failed to settle a score', err),
                  )
                }
                className="h-11 flex-1 rounded-lg border border-amber-400 bg-white px-3 font-semibold text-slate-900 active:bg-amber-100"
              >
                Use {who(c.devices[i]).toLowerCase()}: {spoken(c.field, v)}
              </button>
            ))}
          </div>
        </div>
      ))}
    </section>
  )
}
