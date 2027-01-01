import { useRef, useState } from 'react'
import { cellLabel, possible } from '@/domain/oneTap'
import { conflictsIn, isDone, winnerOf, type ScoreEntry, type ScoreOp } from '@/domain/scoreOps'
import { formatVsPar } from '@/domain/round'
import type { RoundSeed } from '@/domain/watchLink'

interface Props {
  seed: RoundSeed
  ops: ScoreOp[]
  onEnter: (hole: number, entry: ScoreEntry) => void
  onFinish: () => void
}

const score = (ops: ScoreOp[], hole: number) => winnerOf(ops, hole, 'score') ?? null

/** The watch scoring screen, as the native apps draw it. Gestures match too. */
export function WatchFace({ seed, ops, onEnter, onFinish }: Props) {
  const firstOpen = seed.holes.findIndex((h) => score(ops, h.holeNumber) === null)
  const [index, setIndex] = useState(firstOpen === -1 ? 0 : firstOpen)
  const [shift, setShift] = useState(0)
  const [last, setLast] = useState<{ index: number; text: string; before: ScoreEntry } | null>(null)
  const [list, setList] = useState(false)
  const start = useRef<number | null>(null)
  const hole = seed.holes[index]
  const scored = seed.holes.filter((h) => score(ops, h.holeNumber) !== null)
  const vsPar = scored.reduce((n, h) => n + (score(ops, h.holeNumber) as number) - h.par, 0)
  const conflict = conflictsIn(ops)[0]
  const left = seed.holes.length - scored.length

  if (isDone(ops)) {
    return (
      <div className="w-center">
        <p className="w-big">{scored.reduce((n, h) => n + (score(ops, h.holeNumber) as number), 0)}</p>
        <p>{formatVsPar(vsPar)} · round finished</p>
      </div>
    )
  }

  if (conflict) {
    return (
      <div className="w-center">
        <p>
          Hole {conflict.hole}: which {conflict.field}?
        </p>
        {conflict.values.map((v, i) => (
          <button key={String(v)} className="w-wide" onClick={() => onEnter(conflict.hole, { [conflict.field]: v })}>
            {conflict.devices[i].startsWith('w-') ? 'Watch' : 'Phone'}{' '}
            {v === null ? 'blank' : conflict.field === 'fairway' ? (v ? 'hit' : 'missed') : v}
          </button>
        ))}
      </div>
    )
  }

  if (list) {
    return (
      <div className="w-list">
        <button className="w-wide" onClick={() => { setList(false); onFinish() }}>
          Finish{left > 0 ? ` (${left} blank)` : ''}
        </button>
        {seed.holes.map((h, i) => (
          <button key={h.holeNumber} className="w-wide" onClick={() => { setIndex(i); setShift(0); setList(false) }}>
            Hole {h.holeNumber} <b>{score(ops, h.holeNumber) ?? '–'}</b>
          </button>
        ))}
      </div>
    )
  }

  function record(s: number, putts: number, dx: number) {
    const fairway = hole.par < 4 || Math.abs(dx) < 18 ? undefined : dx > 0 ? 1 : 0
    const n = hole.holeNumber
    const before: ScoreEntry = { score: score(ops, n), putts: winnerOf(ops, n, 'putts') ?? null }
    if (fairway !== undefined) before.fairway = (winnerOf(ops, n, 'fairway') ?? null) as 0 | 1 | null
    onEnter(n, { score: s, putts, fairway })
    setLast({ index, before, text: `${n}: ${cellLabel(s, putts, fairway === undefined ? undefined : fairway === 1)}` })
    setShift(0)
    if (index < seed.holes.length - 1) setIndex(index + 1)
    else setList(true)
  }

  return (
    <div className="w-hole">
      <button className="w-head" onClick={() => setList(true)} aria-label={`Hole ${hole.holeNumber}, open hole list`}>
        <b>{hole.holeNumber}</b>
        <span>
          Par {hole.par} · {hole.yardage}
        </span>
        <b>{formatVsPar(vsPar)}</b>
      </button>
      <div
        className="w-grid"
        onWheel={(e) => setShift((v) => Math.max(2 - hole.par, Math.min(5, v + Math.sign(e.deltaY))))}
      >
        {[-1, 0, 1, 2].map((d) => {
          const s = hole.par + d + shift
          return [1, 2, 3].map((p) => (
            <button
              key={`${d}-${p}`}
              disabled={!possible(s, p)}
              aria-label={cellLabel(s, p)}
              className={d + shift === 0 ? 'w-par' : ''}
              onPointerDown={(e) => {
                start.current = e.clientX
                e.currentTarget.setPointerCapture(e.pointerId)
              }}
              onPointerUp={(e) => {
                if (start.current !== null) record(s, p, e.clientX - start.current)
                start.current = null
              }}
              onPointerCancel={() => (start.current = null)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') record(s, p, 0)
              }}
            >
              <b>{s}</b>
              <small>{p === 1 ? '1 putt' : `${p} putts`}</small>
            </button>
          ))
        })}
      </div>
      {last ? (
        <button
          className="w-foot"
          onClick={() => {
            onEnter(seed.holes[last.index].holeNumber, last.before)
            setIndex(last.index)
            setLast(null)
          }}
        >
          {last.text} <b>Undo</b>
        </button>
      ) : (
        <p className="w-foot">{hole.par > 3 ? 'Flick right: fairway hit' : 'Tap score and putts'}</p>
      )}
    </div>
  )
}
