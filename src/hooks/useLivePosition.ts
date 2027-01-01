import { useCallback, useEffect, useState } from 'react'

export interface LivePosition {
  lat: number
  lng: number
  /** Radius in metres the phone is fairly sure of. */
  accuracy: number
}

export type LivePositionStatus = 'unsupported' | 'off' | 'waiting' | 'on' | 'denied'

const SUPPORTED = typeof navigator !== 'undefined' && 'geolocation' in navigator

/**
 * Follow the player's position while mounted. Never prompts by itself: it starts
 * on `start()`, or straight away when location was already allowed for the app.
 */
export function useLivePosition(): {
  status: LivePositionStatus
  position: LivePosition | null
  start: () => void
} {
  const [status, setStatus] = useState<LivePositionStatus>(SUPPORTED ? 'off' : 'unsupported')
  const [position, setPosition] = useState<LivePosition | null>(null)
  const [watching, setWatching] = useState(false)

  useEffect(() => {
    if (!SUPPORTED || !navigator.permissions?.query) return
    let stale = false
    navigator.permissions
      .query({ name: 'geolocation' })
      .then((p) => {
        if (!stale && p.state === 'granted') setWatching(true)
      })
      .catch(() => undefined)
    return () => {
      stale = true
    }
  }, [])

  useEffect(() => {
    if (!watching) return
    setStatus('waiting')
    const id = navigator.geolocation.watchPosition(
      ({ coords }) => {
        setPosition({ lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy })
        setStatus('on')
      },
      (err) => {
        // An old fix would give wrong yardages as the player walks on.
        setPosition(null)
        if (err.code === err.PERMISSION_DENIED) {
          setStatus('denied')
          setWatching(false)
        } else {
          setStatus('waiting')
        }
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    )
    return () => navigator.geolocation.clearWatch(id)
  }, [watching])

  const start = useCallback(() => {
    if (SUPPORTED) setWatching(true)
  }, [])

  return { status, position, start }
}
