/** Paints one green's slopes on a canvas: heat bands, height lines, downhill arrows. */
import {
  contours,
  decodeHeights,
  insideRing,
  slopeAt,
  slopeField,
  type ContourSegment,
  type MapGreen,
  type Pt,
  type SlopeField,
} from '@/domain/courseMap'
import { bandOf } from './slopeColours'

/** Height lines every 10 cm (about 4 inches), heavier every 50 cm. */
export const CONTOUR_M = 0.1
const MARGIN_M = 1.5
/** Flatter than this has no dependable direction in 1 m survey heights. */
const ARROW_MIN_PERCENT = 0.7

export interface GreenModel {
  green: MapGreen
  slopes: SlopeField
  lines: ContourSegment[]
  /** Heat bands already painted, by the direction they are turned to. */
  heat: Map<string, HTMLCanvasElement>
}

export function modelGreen(green: MapGreen): GreenModel {
  const heights = decodeHeights(green.raw)
  return { green, slopes: slopeField(heights), lines: contours(heights, CONTOUR_M), heat: new Map() }
}

/** Where the green sits on a canvas: `up` is the map direction pointing to the top. */
export interface Placement {
  widthM: number
  heightM: number
  toCanvas: (p: Pt) => Pt
  toMap: (p: Pt) => Pt
  up: Pt
}

/** Canvas units here are metres; the caller scales to pixels. */
export function placeGreen(green: MapGreen, up: Pt): Placement {
  const across = (p: Pt) => p.x * up.y - p.y * up.x
  const along = (p: Pt) => p.x * up.x + p.y * up.y
  const a = green.ring.map(across)
  const l = green.ring.map(along)
  const left = Math.min(...a) - MARGIN_M
  const top = Math.max(...l) + MARGIN_M
  return {
    widthM: Math.max(...a) + MARGIN_M - left,
    heightM: top - (Math.min(...l) - MARGIN_M),
    toCanvas: (p) => ({ x: across(p) - left, y: top - along(p) }),
    toMap: (q) => {
      const s = q.x + left
      const t = top - q.y
      return { x: s * up.y + t * up.x, y: -s * up.x + t * up.y }
    },
    up,
  }
}

const HEAT_STEP_M = 0.25

/** The heat bands at one pixel per step, painted once: zooming only stretches them. */
function heatLayer({ slopes, heat }: GreenModel, place: Placement): HTMLCanvasElement {
  const key = `${place.up.x},${place.up.y}`
  const done = heat.get(key)
  if (done) return done
  const layer = document.createElement('canvas')
  layer.width = Math.ceil(place.widthM / HEAT_STEP_M)
  layer.height = Math.ceil(place.heightM / HEAT_STEP_M)
  const ctx = layer.getContext('2d')
  for (let y = 0; ctx && y < layer.height; y++) {
    for (let x = 0; x < layer.width; x++) {
      const s = slopeAt(slopes, place.toMap({ x: (x + 0.5) * HEAT_STEP_M, y: (y + 0.5) * HEAT_STEP_M }))
      if (!s) continue
      ctx.fillStyle = bandOf(s.percent).colour
      ctx.fillRect(x, y, 1, 1)
    }
  }
  heat.set(key, layer)
  return layer
}

export function drawGreen(
  ctx: CanvasRenderingContext2D,
  model: GreenModel,
  place: Placement,
  pxPerM: number,
  arrowEveryM: number,
): void {
  const { green, slopes, lines } = model
  const at = (p: Pt) => {
    const q = place.toCanvas(p)
    return { x: q.x * pxPerM, y: q.y * pxPerM }
  }
  const outline = new Path2D()
  green.ring.forEach((p, i) => {
    const q = at(p)
    if (i === 0) outline.moveTo(q.x, q.y)
    else outline.lineTo(q.x, q.y)
  })
  outline.closePath()

  ctx.fillStyle = '#dcfce7'
  ctx.fillRect(0, 0, place.widthM * pxPerM, place.heightM * pxPerM)

  ctx.save()
  ctx.clip(outline)
  const heat = heatLayer(model, place)
  ctx.imageSmoothingEnabled = false
  const step = HEAT_STEP_M * pxPerM
  if (heat.width && heat.height) ctx.drawImage(heat, 0, 0, heat.width * step, heat.height * step)
  for (const heavy of [false, true]) {
    ctx.beginPath()
    for (const { level, a, b } of lines) {
      if ((Math.round(level / CONTOUR_M) % 5 === 0) !== heavy) continue
      const p = at(a)
      const q = at(b)
      ctx.moveTo(p.x, p.y)
      ctx.lineTo(q.x, q.y)
    }
    ctx.strokeStyle = heavy ? 'rgba(15,23,42,0.6)' : 'rgba(15,23,42,0.28)'
    ctx.lineWidth = heavy ? 1.25 : 0.75
    ctx.stroke()
  }
  ctx.restore()

  // Arrows on a grid fixed to the picture, pointing downhill, longer where steeper.
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (let y = arrowEveryM / 2; y < place.heightM; y += arrowEveryM) {
    for (let x = arrowEveryM / 2; x < place.widthM; x += arrowEveryM) {
      const p = place.toMap({ x, y })
      const s = slopeAt(slopes, p)
      if (!s || s.percent < ARROW_MIN_PERCENT) continue
      const half = arrowEveryM * (0.18 + 0.2 * Math.min(1, s.percent / 5))
      const from = { x: p.x - s.downhill.x * half, y: p.y - s.downhill.y * half }
      const to = { x: p.x + s.downhill.x * half, y: p.y + s.downhill.y * half }
      if (!insideRing(from, green.ring) || !insideRing(to, green.ring)) continue
      const tail = at(from)
      const tip = at(to)
      const angle = Math.atan2(tip.y - tail.y, tip.x - tail.x)
      const head = Math.min(6, half * pxPerM * 0.7)
      ctx.beginPath()
      ctx.moveTo(tail.x, tail.y)
      ctx.lineTo(tip.x, tip.y)
      for (const turn of [2.5, -2.5]) {
        ctx.moveTo(tip.x, tip.y)
        ctx.lineTo(tip.x + head * Math.cos(angle + turn), tip.y + head * Math.sin(angle + turn))
      }
      ctx.strokeStyle = s.percent >= 4 ? '#ffffff' : '#1e293b'
      ctx.lineWidth = Math.min(1.75, pxPerM / 6)
      ctx.stroke()
    }
  }

  ctx.strokeStyle = '#14532d'
  ctx.lineWidth = 1.5
  ctx.stroke(outline)
}
