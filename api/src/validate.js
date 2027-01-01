'use strict'

/**
 * Server-side validation of untrusted round JSON pushed to /api/sync/push
 * (PHASE2.md §6.2, §11.7). This is the backend equivalent of the client's
 * `src/domain/backup.ts:validateRound`, hardened for a server that now ingests
 * untrusted input: it builds a clean record from an allowlist of known fields
 * (rather than spreading the body) so nothing unexpected — and nothing
 * server-owned — is ever persisted from the request body.
 *
 * Server-owned fields (userId, version, serverUpdatedAt, serverTs, _ts, ttl) and
 * client-local fields (dirty, owner) are deliberately NOT copied here; the push
 * handler stamps userId/version/serverUpdatedAt itself.
 */

const ROUND_LENGTHS = ['front9', 'back9', '18']
const ROUND_STATUSES = ['draft', 'complete']

/**
 * Numeric limits. Each sits well beyond anything the app can produce (numpad
 * scores 1-20, putt chips 0-5), because a refused round doesn't sync. Score and
 * putt limits are kept in lockstep with src/domain/backup.ts.
 */
const MAX_HOLES = 18
const MAX_SCORE = 99
const MAX_PUTTS = 20
/**
 * Course details snapshotted onto a hole. Manual course entry lets a golfer type
 * any handicap or yardage, so these are clamped rather than refused.
 */
const MAX_PAR = 20
const MAX_HANDICAP = 99
const MAX_YARDAGE = 9999

function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isIntInRange(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi
}

function clampInt(v, hi) {
  return Math.min(hi, Math.max(0, Math.round(v)))
}

/**
 * Sanitize one hole; the four snapshot fields are required finite numbers.
 * An impossible score or putt count refuses the hole, unless `lenient`, where it
 * is dropped instead. A score of 0 means unset, as on the numpad.
 */
function sanitizeHole(h, lenient) {
  if (!isObject(h)) return null
  const { holeNumber, par, handicap, yardage, score, fairwayHit, putts, gir } = h
  if (!isIntInRange(holeNumber, 1, MAX_HOLES)) return null
  if (!Number.isFinite(par)) return null
  if (!Number.isFinite(handicap)) return null
  if (!Number.isFinite(yardage)) return null
  const clean = {
    holeNumber,
    par: clampInt(par, MAX_PAR),
    handicap: clampInt(handicap, MAX_HANDICAP),
    yardage: clampInt(yardage, MAX_YARDAGE),
  }
  if (Number.isFinite(score) && score !== 0) {
    if (isIntInRange(score, 1, MAX_SCORE)) clean.score = score
    else if (!lenient) return null
  }
  if (typeof fairwayHit === 'boolean') clean.fairwayHit = fairwayHit
  if (Number.isFinite(putts)) {
    if (isIntInRange(putts, 0, MAX_PUTTS)) clean.putts = putts
    else if (!lenient) return null
  }
  if (typeof gir === 'boolean') clean.gir = gir
  return clean
}

/**
 * Validate + sanitize a pushed round. Returns a clean content record (no
 * server-owned or client-local fields) or null if it is structurally invalid.
 * `deletedAt` is preserved when present (tombstones are pushed like any round).
 * A tombstone is never refused over its hole values: that would leave the
 * deletion unable to sync and the round alive on other devices.
 */
function validateRound(v) {
  if (!isObject(v)) return null
  const {
    id,
    courseId,
    courseName,
    clubName,
    gender,
    teeName,
    roundLength,
    status,
    date,
    holes,
    notes,
    totalScore,
    totalPar,
    updatedAt,
    deletedAt,
    deduped,
  } = v

  if (typeof id !== 'string' || id === '') return null
  // courseId is an opaque string. Tolerate a legacy finite number from clients
  // that predate the string-id change by coercing it, so their pushes aren't
  // rejected and quarantined. Kept in lockstep with the SPA (src/domain/backup.js).
  const courseIdStr =
    typeof courseId === 'string' && courseId !== ''
      ? courseId
      : typeof courseId === 'number' && Number.isFinite(courseId)
        ? String(courseId)
        : null
  if (courseIdStr === null) return null
  if (typeof courseName !== 'string') return null
  if (typeof clubName !== 'string') return null
  if (gender !== 'male' && gender !== 'female') return null
  if (typeof teeName !== 'string') return null
  if (!ROUND_LENGTHS.includes(roundLength)) return null
  if (!ROUND_STATUSES.includes(status)) return null
  if (typeof date !== 'string') return null
  if (!Array.isArray(holes)) return null

  const deleted = typeof deletedAt === 'string'
  if (!deleted && holes.length > MAX_HOLES) return null
  const cleanHoles = []
  for (const h of holes.slice(0, MAX_HOLES)) {
    const clean = sanitizeHole(h, deleted)
    if (clean) cleanHoles.push(clean)
    else if (!deleted) return null // a single corrupt hole invalidates the round
  }

  const round = {
    id,
    courseId: courseIdStr,
    courseName,
    clubName,
    gender,
    teeName,
    roundLength,
    status,
    date,
    holes: cleanHoles,
    updatedAt: typeof updatedAt === 'string' ? updatedAt : date,
  }
  if (typeof notes === 'string') round.notes = notes
  // Totals are derived from the holes, never taken on trust.
  if (Number.isFinite(totalScore)) {
    round.totalScore = cleanHoles.reduce((sum, h) => sum + (h.score || 0), 0)
  }
  if (Number.isFinite(totalPar)) round.totalPar = cleanHoles.reduce((sum, h) => sum + h.par, 0)
  if (typeof deletedAt === 'string') {
    round.deletedAt = deletedAt
    // Marks a removed duplicate (§11.14), which other devices treat gently.
    if (typeof deduped === 'string') round.deduped = deduped
  }
  return round
}

module.exports = { validateRound }
