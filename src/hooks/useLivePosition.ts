import { useCallback, useEffect, useState } from 'react'
import { followPosition, type LivePosition } from './followPosition'

export type LivePositionStatus = 'unsupported' | 'off' | 'waiting' | 'on' | 'denied'

const SUPPORTED = typeof navigator !== 'undefined' && 'geolocation' in navigator

/**
 * Follow the player's position while mounted. Never prompts by itself: it starts
 * on `start()`, or straight away when location was already allowed for the app.
 * Old fixes are dropped rather than shown (see followPosition.ts).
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
    return followPosition(navigator.geolocation, document, {
      onPosition: (p) => {
        setPosition(p)
        setStatus(p ? 'on' : 'waiting')
      },
      onDenied: () => {
        setStatus('denied')
        setWatching(false)
      },
    })
  }, [watching])

  const start = useCallback(() => {
    if (SUPPORTED) setWatching(true)
  }, [])

  return { status, position, start }
}
