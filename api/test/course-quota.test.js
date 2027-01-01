'use strict'

/**
 * The public course-lookup routes must not be a free pass to GolfCourseAPI:
 * however many requests arrive, and whatever headers they carry, the supplier
 * sees a bounded number of calls. Drives the real registered handlers with a
 * stubbed `fetch` — nothing here touches the network.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')

// CI runs this suite without installing api/ dependencies, so stand in for the
// Functions runtime rather than loading it.
const handlers = {}
const load = Module._load
Module._load = function (request, ...rest) {
  if (request === '@azure/functions') {
    return { app: { http: (name, options) => (handlers[name] = options.handler) } }
  }
  return load.call(this, request, ...rest)
}

delete process.env.COSMOS_ENDPOINT
delete process.env.COSMOS_KEY
delete process.env.GOLF_API_DAILY_BUDGET
delete process.env.GOLF_API_IP_DAILY_LIMIT
process.env.GOLF_API_KEY = 'test-key'

require('../src/functions/search')
require('../src/functions/courses')

let supplierCalls = 0
globalThis.fetch = async (url) => {
  supplierCalls += 1
  const body = String(url).includes('/v1/search')
    ? { courses: [{ id: 'abc', club_name: 'Pine Ridge' }] }
    : { course: { id: 'abc', club_name: 'Pine Ridge' } }
  return { status: 200, text: async () => JSON.stringify(body) }
}

const context = { error() {}, warn() {}, log() {} }

function search(query, headers = {}) {
  const request = {
    query: new URLSearchParams({ search_query: query }),
    headers: new Headers(headers),
    params: {},
  }
  return handlers.search(request, context)
}

function course(id, headers = {}) {
  return handlers.courses(
    { query: new URLSearchParams(), headers: new Headers(headers), params: { id } },
    context,
  )
}

test('500 identical searches make 1 supplier call', async () => {
  const before = supplierCalls
  for (let i = 0; i < 500; i++) assert.equal((await search('pine ridge')).status, 200)
  assert.equal(supplierCalls - before, 1)
})

test('500 concurrent identical lookups make 1 supplier call', async () => {
  const before = supplierCalls
  const results = await Promise.all(Array.from({ length: 500 }, () => course('abc')))
  assert.ok(results.every((r) => r.status === 200))
  assert.equal(supplierCalls - before, 1)
})

test('trivial query variants share one cache entry', async () => {
  const before = supplierCalls
  const variants = [
    'Mount Pleasant',
    'mount pleasant',
    '  MOUNT   PLEASANT  ',
    'Mount Pleasant!!!',
    'mount, pleasant.',
    '\uff2dount Pleasant',
    'mount\tpleasant ??',
  ]
  for (const v of variants) assert.equal((await search(v)).status, 200)
  assert.equal(supplierCalls - before, 1)
})

test('500 distinct queries with forged client IPs stay within the daily budget', async () => {
  let limited = 0
  for (let i = 0; i < 500; i++) {
    const ip = `10.${Math.floor(i / 250)}.${i % 250}.1`
    const res = await search(`course number ${i}`, {
      'x-forwarded-for': `${ip}:1000, ${ip}:1001, 40.70.146.140:23559`,
      'x-ms-forwarded-client-ip': ip,
    })
    if (res.status === 429) limited += 1
  }
  assert.ok(supplierCalls <= 32, `supplier saw ${supplierCalls} calls`)
  assert.ok(limited >= 468)
})

test('a spent budget answers 429 with a reason, and cached answers still work', async () => {
  const res = await search('never seen before')
  assert.equal(res.status, 429)
  assert.equal(JSON.parse(res.body).reason, 'daily-limit')
  assert.equal((await search('pine ridge')).status, 200)
  assert.equal((await course('abc')).status, 200)
})

test('a hand-entered (negative) course id never reaches the supplier', async () => {
  const before = supplierCalls
  process.env.GOLF_API_DAILY_BUDGET = '1000'
  process.env.GOLF_API_IP_DAILY_LIMIT = '1000'
  assert.equal((await course('-1')).status, 404)
  assert.equal(supplierCalls - before, 0)
})
