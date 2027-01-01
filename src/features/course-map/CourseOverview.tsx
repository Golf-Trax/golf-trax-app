import { useMemo, useRef } from 'react'
import type { CourseMap, MapGreen, Pt } from '@/domain/courseMap'
import { greenLetter } from './greenLabel'

interface CourseOverviewProps {
  map: CourseMap
  selected: number | null
  onSelect: (green: MapGreen) => void
  /** The player's position, when known. */
  here?: Pt | null
}

const PAD_M = 25
/** A tap counts for the nearest green within this many CSS pixels. */
const TAP_REACH_PX = 32

const path = (ring: Pt[]) => `M${ring.map((p) => `${p.x} ${-p.y}`).join('L')}Z`
const paths = (rings: Pt[][]) => rings.map(path).join('')

/**
 * The whole course, outlines only — no slopes, so it is fine to show mid-round.
 * Greens are a few pixels wide here, so a tap picks the nearest one; screens that
 * use this also list the greens as buttons for keyboard and screen-reader users.
 */
export function CourseOverview({ map, selected, onSelect, here }: CourseOverviewProps) {
  const svg = useRef<SVGSVGElement>(null)
  const view = useMemo(() => {
    // Framed on greens and their holes; outlying water or a neighbour's fairway may be cut off.
    const pts = [
      ...map.greens.flatMap((g) => g.ring),
      ...map.holes.flatMap((h) => [...h.line, ...h.tees]),
      ...map.tees.flat(),
    ]
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
    for (const p of pts) {
      x0 = Math.min(x0, p.x)
      x1 = Math.max(x1, p.x)
      y0 = Math.min(y0, -p.y)
      y1 = Math.max(y1, -p.y)
    }
    const w = x1 - x0 + 2 * PAD_M
    const text = Math.max(w, y1 - y0 + 2 * PAD_M) / 32
    // Labels sit above their greens, so the top needs room for one.
    const top = y0 - Math.max(PAD_M, 2.5 * text)
    return { x: x0 - PAD_M, y: top, w, h: y1 + PAD_M - top, text }
  }, [map])
  const layers = useMemo(
    () => ({
      water: paths(map.water),
      fairways: paths(map.fairways),
      tees: paths(map.tees),
      bunkers: paths(map.bunkers),
      lines: map.holes
        .map((h) => `M${h.line.map((p) => `${p.x} ${-p.y}`).join('L')}`)
        .filter((d) => d.length > 1)
        .join(''),
    }),
    [map],
  )
  const tags = map.greens.map((g) => {
    const numbers = map.holes.filter((h) => h.green === g.index && h.number !== null)
    return numbers.length ? numbers.map((h) => h.number).join('/') : greenLetter(g)
  })
  const { text } = view

  function handleTap(e: React.MouseEvent) {
    const m = svg.current?.getScreenCTM()
    if (!m) return
    const reach = TAP_REACH_PX / m.a
    const x = (e.clientX - m.e) / m.a
    const y = -(e.clientY - m.f) / m.d
    let best: MapGreen | null = null
    let bestD = reach
    for (const g of map.greens) {
      const d = Math.hypot(g.centre.x - x, g.centre.y - y)
      if (d < bestD) {
        best = g
        bestD = d
      }
    }
    if (best) onSelect(best)
  }

  return (
    <svg
      ref={svg}
      viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
      role="img"
      aria-label={`Map of ${map.name}`}
      onClick={handleTap}
      className="block max-h-[60vh] w-full cursor-pointer rounded-lg bg-[#e7efdd]"
    >
      <path d={layers.fairways} fill="#b9dca0" />
      <path d={layers.water} fill="#9cc9e8" />
      <path d={layers.tees} fill="#7fb968" />
      <path d={layers.bunkers} fill="#f3e3b3" stroke="#cbb679" strokeWidth={0.5} />
      <path
        d={layers.lines}
        fill="none"
        stroke="#ffffff"
        strokeWidth={1.25}
        strokeDasharray="5 4"
        vectorEffect="non-scaling-stroke"
      />
      {map.greens.map((g) => (
        <path
          key={g.index}
          d={path(g.ring)}
          fill={g.heldBack ? '#94a3b8' : '#15803d'}
          stroke={g.index === selected ? '#b91c1c' : '#14532d'}
          strokeWidth={g.index === selected ? 4 : 1}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {map.greens.map((g) => (
        <text
          key={g.index}
          x={g.centre.x}
          y={-g.centre.y - text}
          fontSize={text}
          fontWeight={700}
          textAnchor="middle"
          fill="#0f172a"
          stroke="#ffffff"
          strokeWidth={text / 5}
          paintOrder="stroke"
        >
          {tags[g.index]}
        </text>
      ))}
      {here && (
        <circle
          cx={here.x}
          cy={-here.y}
          r={text / 2.2}
          fill="#2563eb"
          stroke="#ffffff"
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  )
}
