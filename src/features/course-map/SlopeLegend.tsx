import { SLOPE_BANDS } from './slopeColours'

export function SlopeLegend() {
  return (
    <div>
      <p className="text-xs text-slate-600">Slope, %. Arrows point downhill.</p>
      <ul className="mt-1 flex">
        {SLOPE_BANDS.map((b) => (
          <li key={b.label} className="flex-1 text-center text-[11px] tabular-nums text-slate-600">
            <span
              aria-hidden
              className="block h-3 border border-slate-300"
              style={{ backgroundColor: b.colour }}
            />
            {b.label}
          </li>
        ))}
      </ul>
    </div>
  )
}
