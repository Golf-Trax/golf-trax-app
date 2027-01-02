import { Link } from 'react-router-dom'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { ChevronRightIcon, MapIcon } from '@/components/icons'
import { useCourseMap } from './useCourseMap'

/**
 * Opens a course's map. Renders nothing until a map is on this device, or if the
 * map is at fault: it must never stop a round from being set up.
 */
export function CourseMapLink(props: { courseId: string }) {
  return (
    <ErrorBoundary fallback={null}>
      <StoredMapLink {...props} />
    </ErrorBoundary>
  )
}

function StoredMapLink({ courseId }: { courseId: string }) {
  const { status } = useCourseMap(courseId)
  if (status !== 'ready') return null
  return (
    <Link
      to={`/course/${encodeURIComponent(courseId)}/map`}
      className="mt-6 flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm active:bg-slate-50"
    >
      <MapIcon className="h-6 w-6 shrink-0 text-fairway-700" aria-hidden />
      <span className="flex-1">
        <span className="block font-semibold text-slate-900">Course map and green slopes</span>
        <span className="block text-sm text-slate-500">Saved on this phone for use offline</span>
      </span>
      <ChevronRightIcon className="h-5 w-5 text-slate-300" aria-hidden />
    </Link>
  )
}
