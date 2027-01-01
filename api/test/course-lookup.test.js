'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  createCourseLookup,
  normalizeQuery,
  MAX_MEMORY_ENTRIES,
} = require('../src/course-lookup')
const { createCourseStore } = require('../src/course-store')
const { proxyClientIp } = require('../src/share-request')

const context = { error() {}, warn() {}, log() {} }
const DAY = 86_400_000

/** Just enough of a Cosmos container, including conditional increments. */
function fakeContainer() {
  const docs = new Map()
  const error = (code) => Object.assign(new Error(String(code)), { code })
  return {
    docs,
    item: (id) => ({
      read: async () => {
        if (!docs.has(id)) throw error(404)
        return { resource: structuredClone(docs.get(id)) }
      },
      patch: async ({ condition }) => {
        const doc = docs.get(id)
        if (!doc) throw error(404)
        if (doc.count >= Number(/< (\d+)/.exec(condition)[1])) throw error(412)
        doc.count += 1
      },
    }),
    items: {
      create: async (doc) => {
        if (docs.has(doc.id)) throw error(409)
        docs.set(doc.id, structuredClone(doc))
      },
      upsert: async (doc) => void docs.set(doc.id, structuredClone(doc)),
    },
  }
}

function setup({ env = {}, container = null, clock = { t: Date.UTC(2027, 0, 1, 12) } } = {}) {
  const calls = []
  const upstream = { status: 200, body: null, throws: false }
  const now = () => clock.t
  const settings = { GOLF_API_KEY: 'k', ...env }
  const lookup = createCourseLookup({
    env: settings,
    now,
    store: createCourseStore({ getContainer: () => container, now }),
    fetchImpl: async (url) => {
      calls.push(url)
      if (upstream.throws) throw new Error('offline')
      const body = upstream.body ?? JSON.stringify({ courses: [{ id: 'a' }], url })
      return { status: upstream.status, text: async () => body }
    },
  })
  const search = (value, ip = null) => lookup.lookup({ kind: 'search', value, ip, context })
  return { lookup, search, calls, upstream, clock, env: settings }
}

test('normalizeQuery folds trivial variants and keeps name punctuation', () => {
  assert.equal(normalizeQuery('  O\u2019Brien   PARK!! '), "o'brien park")
  assert.equal(normalizeQuery('Winston-Salem & Sons.'), 'winston-salem & sons')
  assert.equal(normalizeQuery('--- !!! ???'), '')
  assert.ok(normalizeQuery('x'.repeat(5000)).length <= 80)
})

test('the daily budget is a setting; 0 switches the supplier off', async () => {
  const three = setup({ env: { GOLF_API_DAILY_BUDGET: '3' } })
  for (let i = 0; i < 10; i++) await three.search(`q${i}`)
  assert.equal(three.calls.length, 3)

  const off = setup({ env: { GOLF_API_DAILY_BUDGET: '0' } })
  assert.equal((await off.search('aa')).status, 429)
  assert.equal(off.calls.length, 0)

  const junk = setup({ env: { GOLF_API_DAILY_BUDGET: 'lots' } })
  for (let i = 0; i < 100; i++) await junk.search(`q${i}`)
  assert.equal(junk.calls.length, 32)
})

test('the budget renews the next day', async () => {
  const s = setup({ env: { GOLF_API_DAILY_BUDGET: '1' } })
  assert.equal((await s.search('aa')).status, 200)
  assert.equal((await s.search('bb')).status, 429)
  s.clock.t += DAY
  assert.equal((await s.search('bb')).status, 200)
})

test('one caller cannot use the whole budget', async () => {
  const s = setup({ env: { GOLF_API_IP_DAILY_LIMIT: '2' } })
  await s.search('aa', '1.1.1.1')
  await s.search('bb', '1.1.1.1')
  const third = await s.search('cc', '1.1.1.1')
  assert.equal(third.status, 429)
  assert.equal(JSON.parse(third.body).reason, 'ip-limit')
  // Cached answers cost nothing, and other callers are unaffected.
  assert.equal((await s.search('aa', '1.1.1.1')).status, 200)
  assert.equal((await s.search('cc', '2.2.2.2')).status, 200)
  assert.equal(s.calls.length, 3)
})

test('one caller at their limit does not refuse others sharing the same request', async () => {
  const s = setup({ env: { GOLF_API_IP_DAILY_LIMIT: '1' }, container: fakeContainer() })
  await s.search('aa', '1.1.1.1')
  const [mine, theirs] = await Promise.all([
    s.search('bb', '1.1.1.1'),
    s.search('bb', '2.2.2.2'),
  ])
  assert.equal(mine.status, 429)
  assert.equal(theirs.status, 200)
})

test('forged forwarding headers do not change the counted address', () => {
  const ip = (xff) => proxyClientIp({ headers: new Headers({ 'x-forwarded-for': xff }) })
  assert.equal(ip('204.111.129.146:35411, 40.70.146.140:23559'), '204.111.129.146')
  assert.equal(ip('6.6.6.6, 204.111.129.146:35411, 40.70.146.140:23559'), '204.111.129.146')
})

test('a stale answer is served when it cannot be refreshed', async () => {
  for (const [name, breakIt] of [
    ['budget spent', (s) => (s.env.GOLF_API_DAILY_BUDGET = '0')],
    ['supplier 500', (s) => (s.upstream.status = 500)],
    ['supplier 429', (s) => (s.upstream.status = 429)],
    ['offline', (s) => (s.upstream.throws = true)],
    ['junk 200', (s) => (s.upstream.body = '<html>')],
  ]) {
    const s = setup()
    const first = await s.search('aa')
    s.clock.t += 8 * DAY
    breakIt(s)
    const later = await s.search('aa')
    assert.equal(later.status, 200, name)
    assert.equal(later.body, first.body, name)
    assert.equal(later.headers['X-Course-Cache'], 'stale', name)
  }
})

test('errors are not cached', async () => {
  const s = setup()
  s.upstream.status = 500
  assert.equal((await s.search('aa')).status, 500)
  s.upstream.status = 200
  s.upstream.body = '{"error":"nope"}'
  assert.equal((await s.search('aa')).status, 502)
  s.upstream.body = null
  assert.equal((await s.search('aa')).status, 200)
  assert.equal(s.calls.length, 3)
})

test('after the supplier says 429, it is left alone for a while', async () => {
  const s = setup()
  s.upstream.status = 429
  assert.equal((await s.search('aa')).status, 429)
  assert.equal((await s.search('bb')).status, 429)
  assert.equal(s.calls.length, 1)
  s.upstream.status = 200
  s.clock.t += 16 * 60_000
  assert.equal((await s.search('bb')).status, 200)
})

test('the in-memory cache is bounded', async () => {
  const s = setup({ env: { GOLF_API_DAILY_BUDGET: '100000' } })
  for (let i = 0; i < MAX_MEMORY_ENTRIES + 50; i++) await s.search(`q${i}`)
  assert.equal(s.lookup.size().entries, MAX_MEMORY_ENTRIES)

  s.upstream.body = JSON.stringify({ courses: [], pad: 'x'.repeat(900_000) })
  for (let i = 0; i < 20; i++) await s.search(`big${i}`)
  assert.ok(s.lookup.size().chars <= 10_000_000)
})

test('with Cosmos, cache and budget are shared between instances', async () => {
  const container = fakeContainer()
  const env = { GOLF_API_DAILY_BUDGET: '5' }
  const instances = [1, 2, 3].map(() => setup({ env, container }))
  await Promise.all(
    Array.from({ length: 500 }, (_, i) => instances[i % 3].search(`q${i}`)),
  )
  const total = () => instances.reduce((n, s) => n + s.calls.length, 0)
  assert.equal(total(), 5)

  // A fresh (cold-started) instance sees both the cache and the spent budget.
  const cold = setup({ env, container })
  const key = new URL(instances[0].calls[0]).searchParams.get('search_query')
  assert.equal((await cold.search(key)).status, 200)
  assert.equal((await cold.search('something else')).status, 429)
  assert.equal(cold.calls.length, 0)
})

test('a missing container or broken Cosmos never fails a lookup', async () => {
  const missing = () => Promise.reject(Object.assign(new Error('NotFound'), { code: 404 }))
  const noContainer = {
    item: () => ({ read: missing, patch: missing }),
    items: { create: missing, upsert: missing },
  }
  const dead = () => Promise.reject(new Error('unreachable'))
  const broken = { item: () => ({ read: dead, patch: dead }), items: { create: dead, upsert: dead } }

  for (const container of [noContainer, broken]) {
    const s = setup({ env: { GOLF_API_DAILY_BUDGET: '2' }, container })
    assert.equal((await s.search('aa', '1.1.1.1')).status, 200)
    assert.equal((await s.search('aa', '1.1.1.1')).status, 200)
    assert.equal((await s.search('bb', '1.1.1.1')).status, 200)
    assert.equal((await s.search('cc', '1.1.1.1')).status, 429)
    assert.equal(s.calls.length, 2)
  }
})
