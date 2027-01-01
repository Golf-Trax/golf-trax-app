/**
 * Latitude/longitude <-> UTM metres on the GRS80 ellipsoid (NAD83 UTM, EPSG:269xx),
 * the frame the course maps are drawn in. Krüger's series to fourth order: well
 * under a millimetre inside a zone.
 *
 * Phones report WGS84, which sits 1-2 m from NAD83 in the US. That is not
 * corrected: it is below a phone's own error, and the pipeline treats the
 * outlines' WGS84 positions the same way.
 */
const A = 6378137
const F = 1 / 298.257222101
const K0 = 0.9996
const E0 = 500000
const N = F / (2 - F)
const RECTIFYING_RADIUS = (A / (1 + N)) * (1 + N ** 2 / 4 + N ** 4 / 64)
const ECC = Math.sqrt(F * (2 - F))

const ALPHA = [
  N / 2 - (2 * N ** 2) / 3 + (5 * N ** 3) / 16 + (41 * N ** 4) / 180,
  (13 * N ** 2) / 48 - (3 * N ** 3) / 5 + (557 * N ** 4) / 1440,
  (61 * N ** 3) / 240 - (103 * N ** 4) / 140,
  (49561 * N ** 4) / 161280,
]
const BETA = [
  N / 2 - (2 * N ** 2) / 3 + (37 * N ** 3) / 96 - N ** 4 / 360,
  N ** 2 / 48 + N ** 3 / 15 - (437 * N ** 4) / 1440,
  (17 * N ** 3) / 480 - (37 * N ** 4) / 840,
  (4397 * N ** 4) / 161280,
]

const rad = (d: number) => (d * Math.PI) / 180
const deg = (r: number) => (r * 180) / Math.PI
const centralMeridian = (zone: number) => rad(zone * 6 - 183)

/** Northern-hemisphere UTM easting/northing in metres. */
export function latLonToUtm(lat: number, lon: number, zone: number): { e: number; n: number } {
  const s = Math.sin(rad(lat))
  const dl = rad(lon) - centralMeridian(zone)
  const t = Math.sinh(Math.atanh(s) - ECC * Math.atanh(ECC * s))
  const xi = Math.atan2(t, Math.cos(dl))
  const eta = Math.asinh(Math.sin(dl) / Math.hypot(t, Math.cos(dl)))
  let x = eta
  let y = xi
  ALPHA.forEach((a, i) => {
    const j = 2 * (i + 1)
    x += a * Math.cos(j * xi) * Math.sinh(j * eta)
    y += a * Math.sin(j * xi) * Math.cosh(j * eta)
  })
  return { e: E0 + K0 * RECTIFYING_RADIUS * x, n: K0 * RECTIFYING_RADIUS * y }
}

export function utmToLatLon(e: number, n: number, zone: number): { lat: number; lon: number } {
  const y = n / (K0 * RECTIFYING_RADIUS)
  const x = (e - E0) / (K0 * RECTIFYING_RADIUS)
  let xi = y
  let eta = x
  BETA.forEach((b, i) => {
    const j = 2 * (i + 1)
    xi -= b * Math.sin(j * y) * Math.cosh(j * x)
    eta -= b * Math.cos(j * y) * Math.sinh(j * x)
  })
  const lon = centralMeridian(zone) + Math.atan2(Math.sinh(eta), Math.cos(xi))
  // Conformal -> geodetic latitude; the iteration gains ~2.5 digits a step.
  const q = Math.asinh(Math.sin(xi) / Math.hypot(Math.sinh(eta), Math.cos(xi)))
  let s = Math.tanh(q)
  for (let i = 0; i < 6; i++) s = Math.tanh(q + ECC * Math.atanh(ECC * s))
  return { lat: deg(Math.asin(s)), lon: deg(lon) }
}

/** Map metres per ground metre at an easting (sea level): 0.9996 mid-zone, ~1.001 at the edge. */
export function utmScale(e: number): number {
  return K0 * (1 + ((e - E0) / (K0 * 6_371_000)) ** 2 / 2)
}
