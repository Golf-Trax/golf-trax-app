/** Keeps a phone position fresh, without React so the rules can be tested. */
export interface LivePosition {
  lat: number
  lng: number
  /** Radius in metres the phone is fairly sure of. */
  accuracy: number
  /** When the phone took the fix, epoch ms. */
  at: number
}

/** A player walks about 25 m in this time, so an older fix gives wrong yardages. */
export const MAX_FIX_AGE_MS = 20_000
const CHECK_MS = 5_000
const DAY_MS = 86_400_000

/** The fix's own time, unless the phone reports nonsense (some count from another year). */
export function fixTime(timestamp: number, now: number): number {
  return timestamp <= now && now - timestamp < DAY_MS ? timestamp : now
}

export interface FollowEvents {
  /** A new fix, or null when the last one can no longer be trusted. */
  onPosition: (p: LivePosition | null) => void
  onDenied: () => void
}

/**
 * Watch the position until the returned function is called. The watch stops while
 * the page is hidden, to save the battery, and a fix never outlives
 * {@link MAX_FIX_AGE_MS}. Some browsers say nothing while the phone lies still, so
 * the watch is restarted halfway to that age to get a fresh fix.
 */
export function followPosition(
  geo: Pick<Geolocation, 'watchPosition' | 'clearWatch'>,
  page: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
  { onPosition, onDenied }: FollowEvents,
): () => void {
  let id: number | null = null
  let timer: ReturnType<typeof setInterval> | undefined
  let at: number | null = null
  let startedAt = 0

  const drop = () => {
    at = null
    onPosition(null)
  }
  const unwatch = () => {
    if (id !== null) geo.clearWatch(id)
    id = null
  }
  const watch = () => {
    unwatch()
    startedAt = Date.now()
    id = geo.watchPosition(
      ({ coords, timestamp }) => {
        const now = Date.now()
        const t = fixTime(timestamp, now)
        if (now - t > MAX_FIX_AGE_MS) return
        at = t
        onPosition({ lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy, at: t })
      },
      (err) => {
        drop()
        if (err.code === 1 /* PERMISSION_DENIED */) {
          stop()
          onDenied()
        }
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    )
  }
  const check = () => {
    if (at === null) return
    const now = Date.now()
    if (now - at > MAX_FIX_AGE_MS) drop()
    if (now - Math.max(at ?? 0, startedAt) >= MAX_FIX_AGE_MS / 2) watch()
  }
  const pause = () => {
    clearInterval(timer)
    timer = undefined
    unwatch()
  }
  const resume = () => {
    if (timer !== undefined) return
    watch()
    timer = setInterval(check, CHECK_MS)
  }
  const onVisibility = () => {
    // Whatever we knew before the phone went into a pocket is out of date.
    drop()
    if (page.visibilityState === 'hidden') pause()
    else resume()
  }
  function stop() {
    page.removeEventListener('visibilitychange', onVisibility)
    pause()
  }

  page.addEventListener('visibilitychange', onVisibility)
  if (page.visibilityState !== 'hidden') resume()
  return stop
}
