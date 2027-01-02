import { describe, expect, it } from 'vitest'
import { latLonToUtm, utmScale, utmToLatLon } from './utm'

// pyproj: Transformer.from_crs(4326, 26900 + zone, always_xy=True)
const PYPROJ = [
  [18, -76.58029, 39.44388, 364015.6602, 4367227.8978],
  [18, -76.57574, 39.37148, 364266.8804, 4359185.579],
  [10, -121.9497, 36.5686, 593978.3964, 4047530.7297],
  [17, -81.0, 25.5, 500000.0, 2820313.9054],
  [15, -95.9, 48.9, 287474.6001, 5420393.9683],
  [6, -149.9, 61.2, 344173.8641, 6788521.418],
]

describe('UTM', () => {
  it.each(PYPROJ)('matches pyproj in zone %i at %f, %f', (zone, lon, lat, e, n) => {
    const p = latLonToUtm(lat, lon, zone)
    expect(p.e).toBeCloseTo(e, 2)
    expect(p.n).toBeCloseTo(n, 2)
    const back = utmToLatLon(e, n, zone)
    expect(back.lat).toBeCloseTo(lat, 7)
    expect(back.lon).toBeCloseTo(lon, 7)
  })

  it('gives the projection scale', () => {
    expect(utmScale(500000)).toBe(0.9996)
    expect(utmScale(800000)).toBeCloseTo(1.00071, 4)
  })
})
