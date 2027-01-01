import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/** The stores' limits on listing text, applied to the files in `store/`. */
const STORE = path.resolve(__dirname, '../../../store')
const LIMITS: Record<string, number> = {
  'apple/en-US/name.txt': 30,
  'apple/en-US/subtitle.txt': 30,
  'apple/en-US/promotional_text.txt': 170,
  'apple/en-US/description.txt': 4000,
  'apple/en-US/keywords.txt': 100,
  'apple/en-US/release_notes.txt': 4000,
  'apple/review_notes.txt': 4000,
  'google/en-US/title.txt': 30,
  'google/en-US/short_description.txt': 80,
  'google/en-US/full_description.txt': 4000,
  'google/en-US/changelogs/default.txt': 500,
}

/** Apple counts keywords and review notes in bytes, so count bytes everywhere. */
const read = (file: string) => readFileSync(path.join(STORE, file), 'utf-8').trim()
const listings = Object.keys(LIMITS).filter((f) => f.includes('en-US'))

describe('store listing text', () => {
  it.each(Object.entries(LIMITS))('%s fits in %i', (file, limit) => {
    const size = Buffer.byteLength(read(file))
    expect(size).toBeGreaterThan(0)
    expect(size).toBeLessThanOrEqual(limit)
  })

  it('has a limit for every listing file', () => {
    const found = ['apple', 'google'].flatMap((store) =>
      (readdirSync(path.join(STORE, store), { recursive: true }) as string[])
        .filter((f) => f.endsWith('.txt'))
        .map((f) => `${store}/${f.split(path.sep).join('/')}`),
    )
    expect(found.sort()).toEqual(Object.keys(LIMITS).sort())
  })

  it('has keywords Apple accepts', () => {
    const words = read('apple/en-US/keywords.txt').split(',')
    expect(new Set(words).size).toBe(words.length)
    for (const word of words) {
      expect(word).toBe(word.trim())
      expect(word.length, word).toBeGreaterThan(2)
      expect(word).not.toMatch(/golftrax/i)
    }
  })

  it('does not name the other store’s devices', () => {
    for (const file of listings) {
      expect(read(file), file).not.toMatch(
        file.startsWith('apple') ? /android|wear os|google/i : /apple|iphone|ios\b/i,
      )
    }
  })
})
