import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { ChevronLeftIcon, SpinnerIcon } from '@/components/icons'
import { getDraftRounds } from '@/db/roundsRepo'
import {
  allTeeYards,
  approachDirection,
  playsLike,
  riseFromTee,
  type CourseMap,
  type GreenPicks,
  type MapGreen,
  type MapHole,
  type Slope,
} from '@/domain/courseMap'
import { CourseOverview } from './CourseOverview'
import { GreenList } from './GreenList'
import { GreenPicture } from './GreenPicture'
import { MapCredits } from './MapCredits'
import { SlopeLegend } from './SlopeLegend'
import { describeSlopes, greenLabel, holesOn, showsWorked, WORKED_NOTE } from './greenLabel'
import { useCourseMap } from './useCourseMap'
import { useHoleNumbers } from './useHoleNumbers'

/**
 * Course map for planning and practice: the whole course, then any green at full
 * size. The full-size greens, elevation and "plays like" here are not allowed in a
 * round under the Rules of Golf, which is why the in-round panel has none of them.
 */
export function CourseMapPage() {
  const navigate = useNavigate()
  const { courseId } = useParams<{ courseId: string }>()
  const state = useCourseMap(courseId)
  const { status, map } = state
  const drafts = useLiveQuery(() => getDraftRounds(), [], [])
  const playing = drafts.some((r) => r.courseId === courseId)

  return (
    <div className="py-4">
      <header className="mb-3 flex items-center gap-1">
        <button
          type="button"
          onClick={() => navigate(-1)}
          aria-label="Back"
          className="-ml-2 rounded-full p-2 text-slate-500 hover:bg-slate-100"
        >
          <ChevronLeftIcon className="h-6 w-6" aria-hidden />
        </button>
        <h1 className="min-w-0 truncate text-xl font-bold tracking-tight">
          {map?.name || 'Course map'}
        </h1>
      </header>

      {status === 'loading' && (
        <div className="flex items-center justify-center gap-2 py-16 text-slate-500">
          <SpinnerIcon className="h-6 w-6" aria-hidden />
          <span className="text-sm">Loading map…</span>
        </div>
      )}
      {status === 'none' && (
        <p className="rounded-xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-600">
          There’s no map on this phone for this course. If you’re offline, try again with a
          connection.
        </p>
      )}
      {status === 'locked' && (
        <p className="rounded-xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-600">
          Maps for courses other than your home course need a subscription.
        </p>
      )}
      {map && (
        <>
          <p
            className={[
              'mb-3 rounded-lg px-3 py-2 text-sm',
              playing ? 'bg-amber-50 text-amber-900' : 'bg-slate-100 text-slate-700',
            ].join(' ')}
          >
            <strong>For planning and practice.</strong>{' '}
            {playing
              ? 'You have a round in progress here. Under the Rules of Golf, use the smaller green picture on the scoring screen instead.'
              : 'Green maps this large aren’t allowed during a round under the Rules of Golf.'}
          </p>
          <MapBody
            courseId={courseId}
            map={map}
            picks={state.status === 'ready' ? state.picks : undefined}
          />
        </>
      )}
    </div>
  )
}

interface MapBodyProps {
  courseId: string | undefined
  map: CourseMap
  /** Greens the player has pointed out in earlier rounds. */
  picks?: GreenPicks
}

function MapBody({ courseId, map: drawn, picks }: MapBodyProps) {
  const { map, clash } = useHoleNumbers(courseId, drawn, picks)
  const [selected, setSelected] = useState<MapGreen | null>(null)
  const detail = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!selected) return
    detail.current?.scrollIntoView({ block: 'start' })
    // Takes keyboard and screen-reader users to what their tap opened.
    detail.current?.querySelector('h2')?.focus({ preventScroll: true })
  }, [selected])

  return (
    <>
      <CourseOverview map={map} selected={selected?.index ?? null} onSelect={setSelected} />
      <p className="mt-1.5 text-xs text-slate-600">North is up. Tap a green to see its slopes.</p>
      {showsWorked(map) && <p className="mt-1 text-xs text-slate-600">{WORKED_NOTE}</p>}
      {clash.length > 0 && (
        <p className="mt-1 text-xs font-medium text-amber-800">
          Some hole numbers on this map don’t fit the scorecard ({clash.join(', ')}). Check before
          relying on them.
        </p>
      )}
      <div ref={detail} className="scroll-mt-2">
        {selected && <GreenDetail key={selected.index} map={map} green={selected} />}
      </div>
      <h2 className="mb-2 mt-6 text-sm font-semibold text-slate-600">Greens</h2>
      <GreenList map={map} selected={selected?.index ?? null} onSelect={setSelected} />
      <div className="mt-6">
        <MapCredits year={map.surveyYear} />
      </div>
    </>
  )
}

function GreenDetail({ map, green }: { map: CourseMap; green: MapGreen }) {
  const hole = holesOn(map, green)[0] ?? map.holes.find((h) => h.green === green.index) ?? null
  const approach = hole && approachDirection(map, hole)
  const title = greenLabel(map, green)

  return (
    <section className="mt-4 rounded-xl border border-slate-200 bg-white p-3 shadow-sm" aria-label={title}>
      <h2 tabIndex={-1} className="text-lg font-bold text-slate-900 outline-none">
        {title}
        {hole?.par && <span className="ml-2 text-sm font-medium text-slate-500">Par {hole.par}</span>}
      </h2>
      {green.heldBack ? (
        <p className="mt-1 text-sm text-slate-600">
          The outline we have doesn’t sit on this green, so its slopes and yardages are left out.
        </p>
      ) : (
        <>
          <p className="text-sm text-slate-600">
            Typical slope {green.typicalSlope.toFixed(1)}%. Steepest tenth is over{' '}
            {green.steepSlope.toFixed(1)}%.
          </p>
          <BigGreen green={green} approach={approach} title={title} />
          {hole && <TeeTable map={map} hole={hole} />}
        </>
      )}
    </section>
  )
}

function BigGreen({
  green,
  approach,
  title,
}: {
  green: MapGreen
  approach: { x: number; y: number } | null
  title: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [slope, setSlope] = useState<Slope | null>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => setWidth(el.clientWidth)
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    return () => watch.disconnect()
  }, [])

  return (
    <>
      <div ref={box} className="mt-2">
        {width > 0 && (
          <GreenPicture
            green={green}
            approach={approach}
            scale={{ fitWidth: width }}
            label={`Slopes on ${title}: ${describeSlopes(green)}`}
            onInspect={setSlope}
          />
        )}
      </div>
      <p className="my-2 text-sm text-slate-700" aria-live="polite">
        {slope ? (
          <>
            Slope there: <strong className="tabular-nums">{slope.percent.toFixed(1)}%</strong>
          </>
        ) : (
          'Tap the green to read the slope at a spot.'
        )}
      </p>
      <SlopeLegend />
      <p className="mt-2 text-xs text-slate-600">
        {approach ? 'You play in from the bottom.' : 'North is up.'} Lines are 10 cm (4 in) of height
        apart.
      </p>
    </>
  )
}

function TeeTable({ map, hole }: { map: CourseMap; hole: MapHole }) {
  const tees = allTeeYards(map, hole)
  if (!tees.length) return null
  const rows = tees.map((t) => {
    const rise = riseFromTee(map, hole, t.tee)
    return { ...t, rise, plays: rise === null ? null : playsLike(t, rise) }
  })
  const showPlays = rows.some((r) => r.plays !== null)
  return (
    <>
      <table className="mt-4 w-full text-right text-sm tabular-nums text-slate-800">
        <caption className="mb-1 text-left text-sm font-semibold text-slate-600">
          Yards from each tee
        </caption>
        <thead className="text-xs text-slate-500">
          <tr>
            <th className="py-1 text-left font-medium">Tee</th>
            <th className="font-medium">Front</th>
            <th className="font-medium">Middle</th>
            <th className="font-medium">Back</th>
            <th className="font-medium">Climb</th>
            {showPlays && <th className="font-medium">Plays</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-slate-100">
              <td className="py-1.5 text-left">{i + 1}</td>
              <td>{Math.round(r.front)}</td>
              <td className="font-semibold">{Math.round(r.middle)}</td>
              <td>{Math.round(r.back)}</td>
              <td>{r.rise === null ? '–' : formatFeet(r.rise)}</td>
              {showPlays && <td>{r.plays === null ? '–' : Math.round(r.plays)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-1 text-xs text-slate-600">
        Climb is from tee to green.
        {showPlays && ' “Plays” adds a yard for each yard of climb; wind and weather are up to you.'}
      </p>
    </>
  )
}

function formatFeet(metres: number): string {
  const ft = Math.round(metres / 0.3048)
  return `${ft > 0 ? '+' : ft < 0 ? '−' : ''}${Math.abs(ft)} ft`
}
