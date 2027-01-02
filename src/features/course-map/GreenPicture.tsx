import { useEffect, useMemo, useRef } from 'react'
import { slopeAt, type MapGreen, type Pt, type Slope } from '@/domain/courseMap'
import { drawGreen, modelGreen, placeGreen } from './drawGreen'

interface GreenPictureProps {
  green: MapGreen
  /** Direction of play; the picture is turned so the player looks up it. North when null. */
  approach: Pt | null
  /** CSS pixels per metre, or `fit` to fill the width given. */
  scale: number | { fitWidth: number }
  label: string
  /** Called with the slope under a tap; leaves the picture inert when omitted. */
  onInspect?: (slope: Slope | null) => void
}

const NORTH: Pt = { x: 0, y: 1 }

export function GreenPicture({ green, approach, scale, label, onInspect }: GreenPictureProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const model = useMemo(() => modelGreen(green), [green])
  const upX = approach?.x ?? NORTH.x
  const upY = approach?.y ?? NORTH.y
  const place = useMemo(() => placeGreen(green, { x: upX, y: upY }), [green, upX, upY])
  const pxPerM = typeof scale === 'number' ? scale : scale.fitWidth / place.widthM
  const width = place.widthM * pxPerM
  const height = place.heightM * pxPerM

  useEffect(() => {
    const el = canvas.current
    const ctx = el?.getContext('2d')
    if (!el || !ctx) return
    const dpr = Math.min(3, window.devicePixelRatio || 1)
    el.width = Math.round(width * dpr)
    el.height = Math.round(height * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    // About 30 px apart when large; never closer than 3 m, the span slope is measured over.
    drawGreen(ctx, model, place, pxPerM, Math.max(3, 30 / pxPerM))
  }, [model, place, pxPerM, width, height])

  return (
    <canvas
      ref={canvas}
      role="img"
      aria-label={label}
      style={{ width, height }}
      className="mx-auto block max-w-none rounded-lg"
      onClick={
        onInspect &&
        ((e) => {
          const box = e.currentTarget.getBoundingClientRect()
          onInspect(
            slopeAt(
              model.slopes,
              place.toMap({ x: (e.clientX - box.left) / pxPerM, y: (e.clientY - box.top) / pxPerM }),
            ),
          )
        })
      }
    />
  )
}
