'use strict'

/**
 * Drives the real pull handler with auth and Cosmos stubbed, for the
 * full-resync rule (PHASE2.md §11.3): it is judged on when the device last
 * synced (`syncedAt`), never on the pull cursor.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')

// CI runs this suite without installing api/ dependencies.
const handlers = {}
const load = Module._load
Module._load = function (request, ...rest) {
  if (request === '@azure/functions') {
    return { app: { http: (name, options) => (handlers[name] = options.handler) } }
  }
  return load.call(this, request, ...rest)
}

function stub(path, exports) {
  const file = require.resolve(path)
  require.cache[file] = { id: file, filename: file, loaded: true, exports }
}
stub('../src/auth', {
  requireAuth: (handler) => (request, context) => handler(request, context, { userId: 'u' }),
})
stub('../src/cosmos', {
  CosmosConfigError: class extends Error {},
  roundsContainer: () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
    // No account-deletion marker.
    item: () => ({ read: async () => ({}) }),
  }),
})
require('../src/functions/sync')

const DAY = 86_400_000
const pull = async (params) => {
  const response = await handlers['sync-pull'](
    { query: new URLSearchParams(params) },
    { error() {} },
  )
  return response.jsonBody ?? JSON.parse(response.body)
}

test('an old cursor alone does not force a resync', async () => {
  const old = String(Date.now() - 200 * DAY)
  assert.equal((await pull({ since: old, syncedAt: String(Date.now()) })).resync, undefined)
  // Clients that predate `syncedAt` delete unpushed edits on resync: never ask.
  assert.equal((await pull({ since: old })).resync, undefined)
})

test('a device that last synced over 90 days ago must resync', async () => {
  const stale = String(Date.now() - 91 * DAY)
  const body = await pull({ since: '0', syncedAt: stale })
  assert.equal(body.resync, true)
  assert.equal(typeof body.serverNow, 'number')
})
