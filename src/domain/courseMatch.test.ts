import { describe, expect, it } from 'vitest'
import type { IndexRow } from './courseMap'
import { matchCourse, tilesNear } from './courseMatch'

const at = { lat: 39.5, lng: -98.5 }
/** A map `km` north of the course. */
const row = (name: string, km = 0.3, greens = 18): IndexRow => [name || 'x', name, -98.5, 39.5 + km / 111, greens]
const match = (clubName: string, courseName: string, rows: IndexRow[]) => {
  const m = matchCourse({ clubName, courseName, at }, rows)
  return m.kind === 'match' ? m.row[1] : m.kind
}

describe('matchCourse', () => {
  it('ignores filler words, abbreviations and accents', () => {
    expect(match('Mt. Pleasant G.C.', 'Mount Pleasant', [row('Mount Pleasant Golf Course')])).toBe('Mount Pleasant Golf Course')
    expect(match('Cañada Hills CC', 'Cañada Hills CC', [row('Canada Hills Country Club')])).toBe('Canada Hills Country Club')
  })

  it('allows a loose location only for a close name', () => {
    expect(match('Pine Ridge', 'Pine Ridge', [row('Pine Ridge Golf Course', 4)])).toBe('Pine Ridge Golf Course')
    expect(match('Pine Ridge Meadows', 'Pine Ridge Meadows', [row('Pine Ridge Lakes', 4)])).toBe('none')
    expect(match('Pine Ridge', 'Pine Ridge', [row('Pine Ridge Golf Course', 8)])).toBe('none')
  })

  it('tells sister courses apart', () => {
    const rows = [row('Bethpage Black Course'), row('Bethpage Red Course', 0.9)]
    expect(match('Bethpage State Park', 'Black', rows)).toBe('Bethpage Black Course')
    expect(match('Bethpage State Park', 'Green', rows)).toBe('none')
    expect(match('Bethpage State Park', 'Bethpage State Park', rows)).toBe('none')
    expect(match('Sandy Hollow', 'Lakes', [row('Sandy Hollow Dunes')])).toBe('none')
  })

  it('wants a whole-club map before accepting one without the course’s own name', () => {
    expect(match('Torrey Pines', 'South', [row('Torrey Pines Golf Course', 0.3, 18)])).toBe('none')
    expect(match('Torrey Pines', 'South', [row('Torrey Pines Golf Course', 0.3, 36)])).toBe('Torrey Pines Golf Course')
    expect(match('Cedar Creek', 'Executive', [row('Cedar Creek Golf Club')])).toBe('none')
  })

  it('refuses two equally good maps', () => {
    expect(match('Estes Park', 'Estes Park', [row('Estes Park Golf Course'), row('Estes Park Golf Course', 1)])).toBe('ambiguous')
  })

  it('refuses a neighbour that shares only part of the name', () => {
    expect(match('Dayton Country Club', 'Dayton Country Club', [row('Dayton Golf Club', 1.2)])).toBe('none')
    expect(match('Oak Hill', 'Oak Hill', [row('Maple Valley')])).toBe('none')
  })

  it('trusts an unnamed map only when close and alone', () => {
    expect(match('Oak Hill', 'Oak Hill', [row('', 0.5)])).toBe('')
    expect(match('Oak Hill', 'Oak Hill', [row('', 1.5)])).toBe('none')
    expect(match('Oak Hill', 'Oak Hill', [row('', 0.5), row('Maple Valley', 1)])).toBe('none')
    expect(match('Oak Hill', 'Oak Hill', [row('', 0.5), row('Oak Hill', 3)])).toBe('Oak Hill')
    expect(match('Oak Hill', 'Black', [row('', 0.5)])).toBe('none')
  })

  it('wants an unnamed map to have most of the card’s greens', () => {
    const kind = (greens: number, holes?: number) =>
      matchCourse({ clubName: 'Oak Hill', courseName: 'Oak Hill', at, holes }, [row('', 0.58, greens)]).kind
    expect(kind(2, 18)).toBe('none')
    expect(kind(9, 18)).toBe('none')
    expect(kind(9, 9)).toBe('match')
    expect(kind(17, 18)).toBe('match')
    expect(kind(2)).toBe('none')
  })

  it('matches nothing against nothing', () => {
    expect(match('Oak Hill', 'Oak Hill', [])).toBe('none')
  })
})

describe('tilesNear', () => {
  it('names squares by their south-west corner, and adds neighbours near an edge', () => {
    expect(tilesNear(at)).toEqual(['39_-99'])
    expect(tilesNear({ lat: 39.01, lng: -98.99 }).sort()).toEqual(['38_-100', '38_-99', '39_-100', '39_-99'])
  })
})
