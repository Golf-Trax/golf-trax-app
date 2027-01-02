import { useEffect, useMemo, useState } from 'react'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { ChevronRightIcon } from '@/components/icons'
import { mapAccess } from '@/course-maps/access'
import { areCourseMapsConfigured } from '@/course-maps/config'
import { ensureCourseMap, getCourseMapRecord, picksFor, saveGreenPick } from '@/db/courseMapsRepo'
import { getCachedCourse } from '@/db/coursesRepo'
import type { HoleEntry } from '@/db/types'
import {
  approachDirection,
  findHole,
  parseCourseMap,
  toLocal,
  type CourseMap,
  type GreenPicks,
  type MapGreen,
  type Pt,
} from '@/domain/courseMap'
import { rulesPxPerMetre } from '@/domain/rulesScale'
import { CourseOverview } from '@/features/course-map/CourseOverview'
import { GreenList } from '@/features/course-map/GreenList'
import { describeSlopes, showsWorked, WORKED_NOTE } from '@/features/course-map/greenLabel'
import { GreenPicture } from '@/features/course-map/GreenPicture'
import { MapCredits } from '@/features/course-map/MapCredits'
import { SlopeLegend } from '@/features/course-map/SlopeLegend'
import { useHoleNumbers } from '@/features/course-map/useHoleNumbers'
import { useLivePosition } from '@/hooks/useLivePosition'
import { describeDoubt, describeSource, isUsableFix, readHole } from './holeReading'

interface HoleMapPanelProps {
  roundId: string
  courseId: string
  hole: HoleEntry
}

/** Several courses share a map this big, so a pick may not hold for the next round. */
const SHARED_MAP_GREENS = 27

/**
 * In-round yardages and green picture for one hole. Follows Rule 4.3a: the green
 * is drawn at 1:480 or smaller and cannot be enlarged, and nothing here gives
 * elevation change or a "plays like" distance, which the Rule forbids in a round.
 *
 * Shows nothing without a map, and a fault in it never reaches the score entry.
 */
export function HoleMapPanel(props: HoleMapPanelProps) {
  if (!areCourseMapsConfigured || !mapAccess(props.courseId).allowed) return null
  return (
    <ErrorBoundary fallback={null}>
      <StoredMapPanel {...props} />
    </ErrorBoundary>
  )
}

function StoredMapPanel({ roundId, courseId, hole }: HoleMapPanelProps) {
  const [loaded, setLoaded] = useState<{ courseId: string; map: CourseMap; picks: GreenPicks } | null>(null)
  const ready = loaded?.courseId === courseId

  // Read on opening and, until there is a map, on each change of hole — not the
  // moment a download ends, which would push the number pad from under a thumb.
  useEffect(() => {
    if (ready) return
    let stale = false
    getCourseMapRecord(courseId)
      .then((record) => {
        if (!stale && record?.file) {
          setLoaded({ courseId, map: parseCourseMap(record.file), picks: picksFor(record, roundId) })
        }
      })
      .catch(() => undefined)
    return () => {
      stale = true
    }
  }, [courseId, roundId, ready, hole.holeNumber])

  // Covers rounds started before the map was downloaded.
  useEffect(() => {
    void getCachedCourse(courseId)
      .then((course) => course && ensureCourseMap(course))
      .catch(() => undefined)
  }, [courseId])

  if (!ready) return null

  function pick(green: MapGreen) {
    setLoaded((l) => l && { ...l, picks: { ...l.picks, [hole.holeNumber]: green.id } })
    const shared = !!loaded && loaded.map.greens.length >= SHARED_MAP_GREENS
    void saveGreenPick(courseId, hole.holeNumber, green.id, shared ? roundId : undefined).catch(
      () => undefined,
    )
  }

  return (
    <Panel courseId={courseId} map={loaded.map} picks={loaded.picks} hole={hole} onPick={pick} />
  )
}

interface PanelProps {
  courseId: string
  map: CourseMap
  picks: GreenPicks
  hole: HoleEntry
  onPick: (green: MapGreen) => void
}

function Panel({ courseId, map: drawn, picks, hole, onPick }: PanelProps) {
  const [open, setOpen] = useState(false)
  const [changing, setChanging] = useState(false)
  const gps = useLivePosition()
  useEffect(() => setChanging(false), [hole.holeNumber])

  const { map, clash } = useHoleNumbers(courseId, drawn, picks)
  const found = useMemo(() => findHole(map, hole.holeNumber, picks), [map, hole.holeNumber, picks])
  const here =
    gps.position && isUsableFix(gps.position)
      ? toLocal(map, gps.position.lat, gps.position.lng)
      : null
  const reading = found && !found.green.heldBack ? readHole(map, found, hole, gps.position) : null
  const doubt =
    found && describeDoubt(reading, found.by, hole.yardage, clash.includes(hole.holeNumber))
  const picking = !found || changing

  return (
    <section
      aria-label="Hole map"
      className="mt-2 rounded-xl border border-slate-200 bg-white shadow-sm"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-[56px] w-full items-center gap-2 px-4 py-2 text-left"
      >
        {reading?.yards ? (
          <span className="grid flex-1 grid-cols-3 text-center">
            <Yards label="Front" value={reading.yards.front} />
            <Yards label="Middle" value={reading.yards.middle} strong />
            <Yards label="Back" value={reading.yards.back} />
          </span>
        ) : (
          <span className="flex-1 text-sm font-medium text-slate-700">
            {!found
              ? `Green map: show which green is hole ${hole.holeNumber}`
              : found.green.heldBack
                ? 'No reliable map of this green'
                : reading?.from === 'green'
                  ? 'You’re on the green'
                  : 'Green map'}
          </span>
        )}
        <ChevronRightIcon
          className={`h-5 w-5 shrink-0 text-slate-400 transition-transform ${open ? '-rotate-90' : 'rotate-90'}`}
          aria-hidden
        />
      </button>

      {found && !found.green.heldBack && (
        <div className="flex items-center justify-between gap-2 px-4 pb-2 text-xs text-slate-600">
          <span>{describeSource(reading, gps.status, gps.position)}</span>
          {gps.status === 'off' && (
            <button
              type="button"
              onClick={gps.start}
              className="-my-2 shrink-0 py-3 font-semibold text-fairway-700 underline underline-offset-2"
            >
              Use my location
            </button>
          )}
        </div>
      )}

      {doubt && <p className="mx-4 mb-2 text-xs font-medium text-amber-800">{doubt}</p>}

      {open && (
        <div className="space-y-3 border-t border-slate-100 px-4 py-3">
          {picking ? (
            <>
              <p className="text-sm text-slate-700">Tap the green for hole {hole.holeNumber}.</p>
              <CourseOverview
                map={map}
                selected={found?.green.index ?? null}
                here={here}
                onSelect={(g) => {
                  onPick(g)
                  setChanging(false)
                }}
              />
              <details>
                <summary className="cursor-pointer py-2 text-sm text-slate-600">Pick from a list</summary>
                <GreenList
                  map={map}
                  selected={found?.green.index ?? null}
                  onSelect={(g) => {
                    onPick(g)
                    setChanging(false)
                  }}
                />
              </details>
              {showsWorked(map) && <p className="text-xs text-slate-600">{WORKED_NOTE}</p>}
            </>
          ) : (
            <>
              {!found.green.heldBack && (
                <RulesGreen
                  green={found.green}
                  approach={found.hole && approachDirection(map, found.hole)}
                  holeNumber={hole.holeNumber}
                />
              )}
              <button
                type="button"
                onClick={() => setChanging(true)}
                className="py-2 text-sm font-semibold text-fairway-700 underline underline-offset-2"
              >
                Wrong green? Change it
              </button>
            </>
          )}
          <MapCredits year={map.surveyYear} />
        </div>
      )}
    </section>
  )
}

function Yards({ label, value, strong }: { label: string; value: number; strong?: boolean }) {
  return (
    <span>
      <span className="block text-xs uppercase tracking-wide text-slate-500">{label}</span>
      <span
        className={`block tabular-nums text-slate-900 ${strong ? 'text-xl font-bold' : 'text-lg font-semibold'}`}
      >
        {Math.round(value)}
      </span>
    </span>
  )
}

/** The green at the largest size the Rules allow, held there whatever the page zoom. */
function RulesGreen({
  green,
  approach,
  holeNumber,
}: {
  green: MapGreen
  approach: Pt | null
  holeNumber: number
}) {
  const [zoom, setZoom] = useState(() => window.visualViewport?.scale ?? 1)
  useEffect(() => {
    const view = window.visualViewport
    if (!view) return
    const update = () => setZoom(view.scale)
    view.addEventListener('resize', update)
    return () => view.removeEventListener('resize', update)
  }, [])

  return (
    <div style={{ touchAction: 'pan-y' }}>
      <GreenPicture
        green={green}
        approach={approach}
        scale={rulesPxPerMetre(Math.min(window.screen.width, window.screen.height), zoom)}
        label={`Slopes on green ${holeNumber}: ${describeSlopes(green)}`}
      />
      <p className="my-2 text-xs text-slate-600">
        {approach ? 'You play in from the bottom.' : 'North is up.'} Kept to the size the Rules of Golf
        allow in a round (1:480). Some competitions ban green maps altogether.
      </p>
      <SlopeLegend />
    </div>
  )
}
