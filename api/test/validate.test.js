'use strict'

/**
 * Tests for the server-side round validator. Focus: courseId is an opaque
 * STRING and a legacy finite number is coerced (not rejected). A rejected push
 * gets quarantined client-side, so accepting valid rounds here matters — see
 * the client port in src/domain/backup.ts. Run with `npm test` in api/.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const { validateRound } = require('../src/validate')

function round(overrides) {
  return {
    id: 'r1',
    courseId: 'yasc0cpx',
    courseName: 'Lubbock CC',
    clubName: 'Lubbock CC',
    gender: 'male',
    teeName: 'Blue',
    roundLength: '18',
    status: 'complete',
    date: '2026-07-01T12:00:00.000Z',
    holes: [{ holeNumber: 1, par: 4, handicap: 5, yardage: 400, score: 5 }],
    ...overrides,
  }
}

test('accepts an opaque string courseId', () => {
  const clean = validateRound(round())
  assert.equal(clean.courseId, 'yasc0cpx')
})

test('coerces a legacy numeric courseId to a string instead of rejecting', () => {
  const clean = validateRound(round({ courseId: -1 }))
  assert.notEqual(clean, null)
  assert.equal(clean.courseId, '-1')
})

test('rejects an empty or non-string/non-number courseId', () => {
  assert.equal(validateRound(round({ courseId: '' })), null)
  assert.equal(validateRound(round({ courseId: null })), null)
  assert.equal(validateRound(round({ courseId: {} })), null)
})

const hole = (overrides) => ({
  holeNumber: 1,
  par: 4,
  handicap: 5,
  yardage: 400,
  score: 5,
  ...overrides,
})

test('rejects impossible scores and putts', () => {
  for (const score of [9999, 100, -1, 4.5, 1e308]) {
    assert.equal(validateRound(round({ holes: [hole({ score })] })), null, `score ${score}`)
  }
  for (const putts of [9999, 21, -1, 1.5]) {
    assert.equal(validateRound(round({ holes: [hole({ putts })] })), null, `putts ${putts}`)
  }
})

test('accepts everything the app lets a golfer enter', () => {
  // Numpad: 1..20 or unset. Putt chips: 0..5. Putts may exceed a score.
  for (let score = 1; score <= 20; score++) {
    for (let putts = 0; putts <= 5; putts++) {
      const clean = validateRound(round({ holes: [hole({ score, putts })] }))
      assert.equal(clean.holes[0].score, score)
      assert.equal(clean.holes[0].putts, putts)
    }
  }
  for (const par of [3, 4, 5, 6, 7]) {
    assert.ok(validateRound(round({ holes: [hole({ par, score: par })] })))
  }
  const eighteen = Array.from({ length: 18 }, (_, i) => hole({ holeNumber: i + 1 }))
  assert.equal(validateRound(round({ holes: eighteen })).holes.length, 18)
})

test('treats a score of 0 as unset, as the numpad does', () => {
  const clean = validateRound(round({ holes: [hole({ score: 0 })] }))
  assert.equal('score' in clean.holes[0], false)
})

test('tidies free-typed course details instead of refusing the round', () => {
  // Manual course entry accepts any number for handicap and yardage.
  const clean = validateRound(
    round({ holes: [hole({ par: 1000, handicap: -3, yardage: 4_000_000 })] }),
  )
  assert.deepEqual(
    [clean.holes[0].par, clean.holes[0].handicap, clean.holes[0].yardage, clean.holes[0].score],
    [20, 0, 9999, 5],
  )
})

test('bounds the number and numbering of holes', () => {
  const many = Array.from({ length: 19 }, (_, i) => hole({ holeNumber: (i % 18) + 1 }))
  assert.equal(validateRound(round({ holes: many })), null)
  for (const holeNumber of [0, 19, 1.5]) {
    assert.equal(validateRound(round({ holes: [hole({ holeNumber })] })), null)
  }
})

test('derives totals from the holes rather than trusting them', () => {
  const clean = validateRound(
    round({
      holes: [hole({ score: 5 }), hole({ holeNumber: 2, par: 3, score: 3 })],
      totalScore: 9999,
      totalPar: -4,
    }),
  )
  assert.equal(clean.totalScore, 8)
  assert.equal(clean.totalPar, 7)
})

test('never refuses a deletion over bad hole values', () => {
  const clean = validateRound(
    round({
      deletedAt: '2027-01-01T00:00:00.000Z',
      holes: [hole({ score: 9999, putts: -1 }), { junk: true }],
    }),
  )
  assert.equal(clean.deletedAt, '2027-01-01T00:00:00.000Z')
  assert.equal(clean.holes.length, 1)
  assert.equal('score' in clean.holes[0], false)
})

test('keeps the removed-duplicate mark on a tombstone only', () => {
  const deletedAt = '2027-01-01T00:00:00.000Z'
  assert.equal(validateRound(round({ deletedAt, deduped: 'r0' })).deduped, 'r0')
  assert.equal(validateRound(round({ deduped: 'r0' })).deduped, undefined)
  assert.equal(validateRound(round({ deletedAt, deduped: 1 })).deduped, undefined)
})
