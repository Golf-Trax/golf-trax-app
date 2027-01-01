'use strict'

/**
 * Cached, rate-limited access to GolfCourseAPI.
 *
 * The supplier's free plan allows only a few dozen requests a day and the two
 * routes in front of it are anonymous, so each request is answered in this
 * order, stopping at the first that can:
 *
 *   1. a fresh cached response
 *   2. the identical request already in flight on this instance
 *   3. the supplier — only within the caller's daily limit AND the global one
 *   4. a stale cached response
 *   5. 429
 *
 * The global daily budget is the guarantee: it depends on nothing the caller
 * sends. The per-caller limit just stops one network using all of it.
 */

const crypto = require('node:crypto')
const { createCourseStore } = require('./course-store')
const { hashIp } = require('./share-store')

const DEFAULT_DAILY_BUDGET = 32
const DEFAULT_IP_DAILY_LIMIT = 12

const DAY_MS = 86_400_000
const SEARCH_FRESH_MS = 7 * DAY_MS
const EMPTY_SEARCH_FRESH_MS = DAY_MS
/** How long "no such course" is believed before the supplier is asked again. */
const MISSING_FRESH_MS = DAY_MS
const COURSE_FRESH_MS = 30 * DAY_MS
/** How long an old response is still worth serving once it can't be refreshed. */
const STALE_MS = 90 * DAY_MS
const COUNTER_TTL_SECONDS = 2 * 86_400
/** Pause after the supplier itself says 429. */
const SUPPLIER_COOLDOWN_MS = 15 * 60_000
const SUPPLIER_TIMEOUT_MS = 10_000

const MAX_MEMORY_ENTRIES = 200
const MAX_MEMORY_CHARS = 10_000_000
/** Cosmos documents top out at 2 MB. */
const MAX_ENTRY_CHARS = 1_000_000

const MAX_QUERY_LENGTH = 80

/**
 * Fold trivial variants of a search (case, spacing, punctuation, width) into one
 * string, which is both the cache key and what the supplier is asked.
 * Apostrophes, hyphens and ampersands inside a name are kept.
 */
function normalizeQuery(raw) {
  return String(raw || '')
    .slice(0, 500)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[^\p{L}\p{M}\p{N}'&-]+/gu, ' ')
    .split(' ')
    .map((word) => word.replace(/^['-]+|['-]+$/g, '').replace(/(['&-])\1+/g, '$1'))
    .filter(Boolean)
    .join(' ')
    .slice(0, MAX_QUERY_LENGTH)
    .trim()
}

/** A non-negative integer app setting, or the default. */
function setting(value, fallback) {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

/** Is this 200 body really an answer, rather than an error dressed as one? */
function parseAnswer(kind, body) {
  let data
  try {
    data = JSON.parse(body)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || data.error) return null
  if (kind === 'search') {
    return Array.isArray(data.courses) ? { empty: data.courses.length === 0 } : null
  }
  return data.course || data.id ? { empty: false } : null
}

function respond(status, body, extra) {
  return { status, headers: { 'Content-Type': 'application/json', ...extra }, body }
}

function fail(status, error) {
  return respond(status, JSON.stringify({ error }))
}

function createCourseLookup({
  env = process.env,
  now = Date.now,
  fetchImpl = (...args) => globalThis.fetch(...args),
  store = createCourseStore({ now }),
} = {}) {
  const memory = new Map() // key → { body, storedAt, empty }, oldest first
  let memoryChars = 0
  const inflight = new Map()
  let day = ''
  let used = 0
  let usedByIp = new Map()
  let spent = false
  let cooldownUntil = 0

  function today() {
    const current = new Date(now()).toISOString().slice(0, 10)
    if (current !== day) {
      day = current
      used = 0
      usedByIp = new Map()
      spent = false
    }
    return day
  }

  function secondsToTomorrow() {
    return Math.ceil((DAY_MS - (now() % DAY_MS)) / 1000)
  }

  // --- cache ---------------------------------------------------------------

  function forget(key) {
    const old = memory.get(key)
    if (!old) return
    memoryChars -= old.body.length
    memory.delete(key)
  }

  function remember(key, entry) {
    forget(key)
    if (entry.body.length > MAX_ENTRY_CHARS) return
    memory.set(key, entry)
    memoryChars += entry.body.length
    while (memory.size > MAX_MEMORY_ENTRIES || memoryChars > MAX_MEMORY_CHARS) {
      forget(memory.keys().next().value)
    }
  }

  const docId = (key) => `coursecache:${crypto.createHash('sha256').update(key).digest('hex')}`

  function isFresh(kind, entry) {
    let ttl = entry.empty ? EMPTY_SEARCH_FRESH_MS : SEARCH_FRESH_MS
    if (kind === 'course') ttl = entry.missing ? MISSING_FRESH_MS : COURSE_FRESH_MS
    return now() - entry.storedAt < ttl
  }

  /** The newest usable copy from memory, then Cosmos; may be stale. */
  async function cached(kind, key, context) {
    let entry = memory.get(key)
    if (entry && isFresh(kind, entry)) {
      remember(key, entry) // keep recently used entries
      return entry
    }
    const doc = await store.read(docId(key), context)
    if (doc && doc.type === 'course-cache' && typeof doc.body === 'string') {
      if (!entry || doc.storedAt > entry.storedAt) {
        entry = {
          body: doc.body,
          storedAt: doc.storedAt,
          empty: !!doc.empty,
          missing: !!doc.missing,
        }
        remember(key, entry)
      }
    }
    // An old "no such course" is never worth serving as a fallback.
    if (entry?.missing && !isFresh(kind, entry)) return null
    return entry && now() - entry.storedAt < STALE_MS ? entry : null
  }

  async function save(key, entry, context) {
    remember(key, entry)
    if (entry.body.length > MAX_ENTRY_CHARS) return
    await store.write(
      { id: docId(key), type: 'course-cache', ...entry, ttl: STALE_MS / 1000 },
      context,
    )
  }

  // --- quotas ----------------------------------------------------------------

  /** One supplier call from this caller's allowance. */
  async function takeForCaller(ip, context) {
    if (!ip) return true
    const limit = setting(env.GOLF_API_IP_DAILY_LIMIT, DEFAULT_IP_DAILY_LIMIT)
    const id = `coursequota:${today()}:${hashIp(ip)}`
    const count = usedByIp.get(id) || 0
    if (count >= limit) return false
    usedByIp.set(id, count + 1)
    return store.take(id, limit, COUNTER_TTL_SECONDS, context)
  }

  /** One supplier call from everyone's allowance. */
  async function takeGlobal(context) {
    const limit = setting(env.GOLF_API_DAILY_BUDGET, DEFAULT_DAILY_BUDGET)
    const id = `coursequota:${today()}`
    // Reserve in memory first, synchronously, so concurrent requests can't all
    // pass the check before any of them is counted.
    if (spent || used >= limit) return false
    used += 1
    const ok = await store.take(id, limit, COUNTER_TTL_SECONDS, context)
    if (!ok) spent = true
    return ok
  }

  // --- lookup ----------------------------------------------------------------

  function limited(reason, error, retryAfter) {
    return respond(429, JSON.stringify({ error, reason }), { 'Retry-After': String(retryAfter) })
  }

  const dailyLimit = () =>
    limited(
      'daily-limit',
      'Course search has reached its daily limit. Try again tomorrow.',
      secondsToTomorrow(),
    )

  const supplierLimit = () =>
    limited(
      'supplier-limit',
      'Course search is busy. Try again later.',
      SUPPLIER_COOLDOWN_MS / 1000,
    )

  const fromCache = (entry, state) =>
    respond(entry.missing ? 404 : 200, entry.body, { 'X-Course-Cache': state })
  const stale = (entry) => fromCache(entry, 'stale')

  /** Go to the supplier for `key`. `ipLimited` marks a refusal specific to this caller. */
  async function refresh({ kind, key, path, ip, old, context }) {
    const orStale = (response) => ({ response: old ? stale(old) : response })

    const apiKey = env.GOLF_API_KEY
    if (!apiKey) {
      context.error('GOLF_API_KEY app setting is not configured')
      return orStale(fail(500, 'Server is missing its GolfCourseAPI key.'))
    }
    if (now() < cooldownUntil) return orStale(supplierLimit())

    today()
    const limit = setting(env.GOLF_API_DAILY_BUDGET, DEFAULT_DAILY_BUDGET)
    if (spent || used >= limit) return orStale(dailyLimit())
    if (!(await takeForCaller(ip, context))) {
      return {
        ipLimited: true,
        ...orStale(
          limited(
            'ip-limit',
            'Too many course lookups from this network today. Try again tomorrow.',
            secondsToTomorrow(),
          ),
        ),
      }
    }
    if (!(await takeGlobal(context))) return orStale(dailyLimit())

    const baseUrl = (env.GOLF_API_BASE_URL || 'https://api.golfcourseapi.com').replace(/\/+$/, '')
    let status
    let body
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(SUPPLIER_TIMEOUT_MS),
      })
      status = res.status
      body = await res.text()
    } catch (err) {
      context.error('Upstream request failed', err)
      return orStale(fail(502, 'Could not reach GolfCourseAPI.'))
    }

    if (status === 200) {
      const answer = parseAnswer(kind, body)
      if (!answer) return orStale(fail(502, 'GolfCourseAPI returned an unexpected response.'))
      await save(key, { body, storedAt: now(), empty: answer.empty }, context)
      return { response: respond(200, body, { 'X-Course-Cache': 'miss' }) }
    }
    context.warn(`GolfCourseAPI answered ${status}`)
    if (status === 429) {
      cooldownUntil = now() + SUPPLIER_COOLDOWN_MS
      return orStale(supplierLimit())
    }
    // A 404 is a real answer about this id; don't paper over it with old data.
    // Remember it for a course id, so asking again costs nothing.
    if (status === 404) {
      if (kind === 'course') {
        await save(key, { body, storedAt: now(), empty: false, missing: true }, context)
      }
      return { response: respond(status, body) }
    }
    return orStale(respond(status, body))
  }

  async function lookup({ kind, value, ip, context }) {
    const key = `${kind}:${value}`
    const path =
      kind === 'search'
        ? `/v1/search?${new URLSearchParams({ search_query: value })}`
        : `/v1/courses/${encodeURIComponent(value)}`

    const old = await cached(kind, key, context)
    if (old && isFresh(kind, old)) return fromCache(old, 'hit')

    while (inflight.has(key)) {
      const shared = await inflight.get(key)
      // The leader hitting ITS caller limit says nothing about ours.
      if (!shared.ipLimited) return shared.response
    }
    // Someone may have finished while we were reading storage.
    const latest = memory.get(key)
    if (latest && isFresh(kind, latest)) return fromCache(latest, 'hit')

    const pending = refresh({ kind, key, path, ip, old, context }).finally(() =>
      inflight.delete(key),
    )
    inflight.set(key, pending)
    return (await pending).response
  }

  return { lookup, size: () => ({ entries: memory.size, chars: memoryChars }) }
}

module.exports = {
  createCourseLookup,
  courseLookup: createCourseLookup(),
  normalizeQuery,
  DEFAULT_DAILY_BUDGET,
  DEFAULT_IP_DAILY_LIMIT,
  MAX_MEMORY_ENTRIES,
}
