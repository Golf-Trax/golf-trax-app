import type { CourseMap, MapGreen } from '@/domain/courseMap'
import { greenLabel } from './greenLabel'

interface GreenListProps {
  map: CourseMap
  selected: number | null
  onSelect: (green: MapGreen) => void
}

/** Every green as a button: the accessible twin of tapping the map. Holes in order first. */
export function GreenList({ map, selected, onSelect }: GreenListProps) {
  const holeOf = (g: MapGreen) => map.holes.find((h) => h.green === g.index && h.number !== null)
  const sorted = [...map.greens].sort((a, b) => {
    const [p, q] = [holeOf(a), holeOf(b)]
    if (!p || !q) return p ? -1 : q ? 1 : a.index - b.index
    return (p.loop ?? '').localeCompare(q.loop ?? '') || (p.number ?? 0) - (q.number ?? 0)
  })
  return (
    <ul className="grid grid-cols-3 gap-1.5">
      {sorted.map((g) => (
        <li key={g.index}>
          <button
            type="button"
            aria-pressed={g.index === selected}
            onClick={() => onSelect(g)}
            className={[
              'min-h-[44px] w-full rounded-lg border px-1 text-sm font-semibold shadow-sm',
              g.index === selected
                ? 'border-fairway-500 bg-fairway-700 text-white'
                : 'border-slate-200 bg-white text-slate-700 active:bg-slate-50',
            ].join(' ')}
          >
            {greenLabel(map, g)}
          </button>
        </li>
      ))}
    </ul>
  )
}
