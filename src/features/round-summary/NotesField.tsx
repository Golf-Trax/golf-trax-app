import { useEffect, useRef, useState } from 'react'
import { getRound } from '@/db/roundsRepo'
import { saveNotes } from '@/db/unsaved'

interface NotesFieldProps {
  roundId: string
  initialNotes: string
}

/**
 * Free-text notes (conditions, playing partners, weather). Every change is saved
 * as it is typed, so there is nothing left to lose on navigation, refresh or the
 * app being closed, and an untouched field never writes. Mount with a `key` per
 * round.
 */
export function NotesField({ roundId, initialNotes }: NotesFieldProps) {
  const [value, setValue] = useState(initialNotes)
  const edits = useRef(0)

  // The stored notes changed (our own write, a restore, sync, another tab). Read
  // them afresh, behind our own writes, and adopt them unless the golfer has
  // typed since, so an old value can never clobber typing.
  useEffect(() => {
    const seen = edits.current
    void getRound(roundId).then((round) => {
      if (round && edits.current === seen) setValue(round.notes ?? '')
    })
  }, [roundId, initialNotes])

  function handleChange(next: string) {
    edits.current += 1
    setValue(next)
    saveNotes(roundId, next, value)
  }

  return (
    <div>
      <label htmlFor="round-notes" className="mb-1.5 block text-sm font-semibold text-slate-600">
        Notes
      </label>
      <textarea
        id="round-notes"
        value={value}
        onChange={(e) => handleChange(e.target.value)}
        rows={3}
        placeholder="Course conditions, playing partners, weather…"
        className="w-full resize-y rounded-xl border border-slate-300 bg-white p-3 text-base shadow-sm outline-none placeholder:text-slate-500 focus:border-fairway-500 focus:ring-2 focus:ring-fairway-500/30"
      />
    </div>
  )
}
