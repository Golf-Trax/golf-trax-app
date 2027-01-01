'use strict'

/**
 * Durable half of the course-lookup cache and quota counters.
 *
 * Lives in the existing `shares` container (partition key `/id`, TTL on) so
 * there is nothing new to provision; `COURSE_CACHE_CONTAINER` points it
 * elsewhere. Documents carry their own `type`, so they can never be served as a
 * share or swept up by the preview-share purge.
 *
 * Everything here is best-effort: any failure (Cosmos unconfigured, container
 * missing, slow, throttled) is reported as "unavailable" and the caller carries
 * on with its in-memory copy. A lookup never fails because of this file.
 */

const { CosmosClient } = require('@azure/cosmos')

/** Longest a lookup will wait on Cosmos before doing without it. */
const TIMEOUT_MS = 2000
/** After a failure, skip Cosmos this long rather than adding latency to every request. */
const RETRY_AFTER_MS = 60_000

let container

/** The configured container, or null when Cosmos isn't set up. */
function defaultContainer() {
  const endpoint = process.env.COSMOS_ENDPOINT
  const key = process.env.COSMOS_KEY
  if (!endpoint || !key) return null
  if (!container) {
    container = new CosmosClient({ endpoint, key })
      .database(process.env.COSMOS_DATABASE || 'golftrax')
      .container(process.env.COURSE_CACHE_CONTAINER || 'shares')
  }
  return container
}

function withTimeout(promise) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Cosmos timed out')), TIMEOUT_MS)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function createCourseStore({ getContainer = defaultContainer, now = Date.now } = {}) {
  let skipUntil = 0

  /** Run `work` against the container; `undefined` means Cosmos was unavailable. */
  async function attempt(context, work) {
    if (now() < skipUntil) return undefined
    try {
      const c = getContainer()
      if (!c) return undefined
      return await withTimeout(work(c))
    } catch (err) {
      skipUntil = now() + RETRY_AFTER_MS
      context.warn('Course cache storage unavailable, using memory only', err)
      return undefined
    }
  }

  /** The stored document, or null. */
  async function read(id, context) {
    const doc = await attempt(context, async (c) => {
      try {
        const { resource } = await c.item(id, id).read()
        return resource || null
      } catch (err) {
        if (err.code === 404) return null
        throw err
      }
    })
    return doc || null
  }

  async function write(doc, context) {
    await attempt(context, (c) => c.items.upsert(doc))
  }

  /**
   * Atomically take one unit from counter `id` if it is below `limit`.
   * Returns false when the counter is full, true when a unit was taken, and
   * true when Cosmos is unavailable (the in-memory counter still applies).
   *
   * A server-side conditional increment rather than read-then-write, so several
   * instances racing each other cannot overshoot.
   */
  async function take(id, limit, ttl, context) {
    const taken = await attempt(context, async (c) => {
      const increment = () =>
        c.item(id, id).patch({
          operations: [{ op: 'incr', path: '/count', value: 1 }],
          condition: `FROM c WHERE c.count < ${Math.trunc(limit)}`,
        })
      try {
        await increment()
        return true
      } catch (err) {
        if (err.code === 412) return false
        if (err.code !== 404) throw err
      }
      try {
        await c.items.create({ id, type: 'course-quota', count: 1, ttl })
        return true
      } catch (err) {
        if (err.code !== 409) throw err
      }
      // Another instance created it between the two calls.
      try {
        await increment()
        return true
      } catch (err) {
        if (err.code === 412) return false
        throw err
      }
    })
    return taken !== false
  }

  return { read, write, take }
}

module.exports = { createCourseStore }
