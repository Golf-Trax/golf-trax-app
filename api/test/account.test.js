'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

/**
 * Account deletion, driven through the REAL function handlers (account, sync,
 * profile). Only the edges are faked: the Cosmos containers, Auth0's HTTP API,
 * and JWT verification. What matters here is ordering between requests, and a
 * test of the pure module alone would not notice a handler that forgot to use it.
 */

const SRC = path.join(__dirname, '..', 'src')

// --- Fakes -----------------------------------------------------------------

/** In-memory container partitioned by userId. `before(op, id, doc)` can interleave or throw. */
function fakeContainer() {
  const docs = new Map()
  const key = (userId, id) => `${userId}\n${id}`
  let etag = 0
  const fail = (code) => Object.assign(new Error(`fake ${code}`), { code })
  const c = {
    docs,
    before: async () => {},
    of: (userId) => [...docs.values()].filter((d) => d.userId === userId),
    put: (doc) =>
      docs.set(key(doc.userId, doc.id), {
        ...doc,
        _etag: String(++etag),
        _ts: Math.floor(Date.now() / 1000),
      }),
    item: (id, userId) => ({
      async read() {
        await c.before('read', id)
        // Like the SDK: a missing item resolves with no resource.
        return { resource: docs.get(key(userId, id)) }
      },
      async delete({ accessCondition } = {}) {
        await c.before('delete', id)
        const current = docs.get(key(userId, id))
        if (!current) throw fail(404)
        if (accessCondition && current._etag !== accessCondition.condition) throw fail(412)
        docs.delete(key(userId, id))
      },
      async replace(doc, { accessCondition }) {
        await c.before('replace', id, doc)
        const current = docs.get(key(userId, id))
        if (!current) throw fail(404)
        if (current._etag !== accessCondition.condition) throw fail(412)
        c.put(doc)
      },
    }),
    items: {
      async create(doc) {
        await c.before('create', doc.id, doc)
        if (docs.has(key(doc.userId, doc.id))) throw fail(409)
        c.put(doc)
      },
      async upsert(doc) {
        await c.before('upsert', doc.id, doc)
        c.put(doc)
        return { resource: doc }
      },
      query: ({ query, parameters }, { partitionKey } = {}) => ({
        async fetchAll() {
          await c.before('query')
          const p = Object.fromEntries(parameters.map((x) => [x.name, x.value]))
          if (partitionKey === undefined) {
            // The only query across users: deletions that were never finished.
            assert.ok(query.startsWith('SELECT c.userId'), query)
            const rows = [...docs.values()].filter(
              (d) => d.type === p['@type'] && d.state === 'pending' && d._ts < p['@before'],
            )
            return { resources: rows.map((d) => ({ userId: d.userId })) }
          }
          let rows = c.of(partitionKey)
          if (query.startsWith('SELECT c.id')) {
            rows = rows.filter((d) => d.id !== p['@marker'])
            assert.equal(query.includes('c.tokenIat <= @cutoff'), '@cutoff' in p)
            if ('@cutoff' in p) {
              rows = rows.filter((d) => d.tokenIat === undefined || d.tokenIat <= p['@cutoff'])
            }
            assert.ok(p['@limit'] <= 100, 'sweep must be paged')
          }
          return { resources: rows.slice(0, p['@limit']) }
        },
      }),
    },
  }
  return c
}

const MGMT = {
  AUTH0_MGMT_DOMAIN: 'tenant.us.auth0.com',
  AUTH0_MGMT_CLIENT_ID: 'mgmt-client',
  AUTH0_MGMT_CLIENT_SECRET: 'mgmt-SECRET',
}
const ME = 'email|me'
const OTHER = 'email|other'
const MARKER = 'account-deletion-marker'

/** Issue times of a token from before the deletion, and of one from a new sign-up. */
const OLD = Math.floor(Date.now() / 1000) - 3600
const NEW = OLD + 7200

function stub(file, exports) {
  const id = require.resolve(file)
  require.cache[id] = { id, filename: id, loaded: true, exports }
}

/** Fresh module graph over fresh fakes; returns a `call` that hits an endpoint. */
function setup(t, { env = MGMT } = {}) {
  for (const id of Object.keys(require.cache)) {
    if (id.startsWith(SRC)) delete require.cache[id]
  }
  const savedEnv = { ...process.env }
  const savedFetch = globalThis.fetch
  t.after(() => {
    process.env = savedEnv
    globalThis.fetch = savedFetch
  })
  for (const name of Object.keys(MGMT)) delete process.env[name]
  Object.assign(process.env, env)

  const rounds = fakeContainer()
  const profile = fakeContainer()
  class CosmosConfigError extends Error {}
  const cosmos = { rounds, profile, configured: true }
  const open = (c) => () => {
    if (!cosmos.configured) throw new CosmosConfigError('COSMOS_ENDPOINT not configured')
    return c
  }
  stub(path.join(SRC, 'cosmos.js'), {
    roundsContainer: open(rounds),
    profileContainer: open(profile),
    CosmosConfigError,
  })
  stub(path.join(SRC, 'auth.js'), {
    requireAuth: (handler) => (req, ctx) => handler(req, ctx, { userId: req.user, claims: { iat: req.iat } }),
  })

  const auth0 = {
    users: new Set([ME, OTHER]),
    calls: [],
    token: () => Response.json({ access_token: 'mgmt-TOKEN', scope: 'delete:users' }),
    remove: (userId) =>
      new Response(null, { status: auth0.users.delete(userId) ? 204 : 404 }),
  }
  globalThis.fetch = async (url, init) => {
    auth0.calls.push({ url, init })
    if (url === 'https://tenant.us.auth0.com/oauth/token') return auth0.token()
    const prefix = 'https://tenant.us.auth0.com/api/v2/users/'
    assert.ok(url.startsWith(prefix), `unexpected request to ${url}`)
    assert.equal(init.method, 'DELETE')
    assert.equal(init.headers.Authorization, 'Bearer mgmt-TOKEN')
    return auth0.remove(decodeURIComponent(url.slice(prefix.length)))
  }

  const handlers = {}
  const { app } = require('@azure/functions')
  t.mock.method(app, 'http', (_name, o) => {
    for (const m of o.methods) handlers[`${m} ${o.route}`] = o.handler
  })
  for (const f of ['account', 'sync', 'profile']) require(path.join(SRC, 'functions', f))

  const logs = []
  const log = (...args) => logs.push(args.map((a) => (a && a.stack) || String(a)).join(' '))
  async function call(route, { user = ME, body, iat = OLD } = {}) {
    const res = await handlers[route](
      {
        user,
        iat,
        method: route.split(' ')[0],
        json: async () => body,
        query: new URLSearchParams(),
        headers: new Headers(),
      },
      { error: log, warn: log, log },
    )
    return { status: res.status, body: JSON.parse(res.body) }
  }
  return { rounds, profile, cosmos, auth0, call, logs }
}

const round = (id, over = {}) => ({
  id,
  courseId: 'c',
  courseName: 'Course',
  clubName: 'Club',
  gender: 'male',
  teeName: 'Blue',
  roundLength: '18',
  status: 'complete',
  date: '2026-12-01',
  holes: [],
  ...over,
})

function seed(s, userId, count) {
  for (let i = 0; i < count; i++) {
    const deleted = i % 10 === 0 ? { deletedAt: '2026-12-02T00:00:00Z' } : {}
    s.rounds.put({ ...round(`r${i}`), userId, version: 1, serverTs: i + 1, ...deleted })
  }
  s.profile.put({ id: userId, userId, name: 'Name', version: 1 })
}

const userRounds = (s, userId) => s.rounds.of(userId).filter((d) => d.id !== MARKER)
const marker = (s, userId) => s.rounds.of(userId).find((d) => d.id === MARKER)
const snapshot = (s) => JSON.stringify([[...s.rounds.docs], [...s.profile.docs]])
const GONE_CODE = 'account_deleted'

function assertErased(s) {
  assert.deepEqual(userRounds(s, ME), [])
  assert.deepEqual(s.profile.of(ME), [])
  assert.equal(s.auth0.users.has(ME), false)
  assert.equal(marker(s, ME).state, 'complete')
}

// --- Nothing happens unless it can be finished -------------------------------

for (const name of Object.keys(MGMT)) {
  test(`503 and nothing deleted when ${name} is missing`, async (t) => {
    const s = setup(t, { env: { ...MGMT, [name]: '' } })
    seed(s, ME, 3)
    const before = snapshot(s)
    const res = await s.call('DELETE account')
    assert.equal(res.status, 503)
    assert.match(res.body.error, /Nothing was deleted/)
    assert.equal(snapshot(s), before)
    assert.equal(s.auth0.calls.length, 0)
    assert.match(s.logs.join(), new RegExp(name))
  })
}

test('wrong credentials or a missing permission delete nothing (503)', async (t) => {
  const s = setup(t)
  seed(s, ME, 3)
  const before = snapshot(s)
  for (const token of [
    () => Response.json({ error: 'access_denied' }, { status: 401 }),
    () => Response.json({ error: 'access_denied' }, { status: 403 }),
    () => Response.json({ access_token: 'x', scope: 'read:users' }),
  ]) {
    s.auth0.token = token
    assert.equal((await s.call('DELETE account')).status, 503)
    assert.equal(snapshot(s), before)
  }
})

test('missing storage settings are a 503, and the user is not deleted', async (t) => {
  const s = setup(t)
  s.cosmos.configured = false
  assert.equal((await s.call('DELETE account')).status, 503)
  assert.equal(s.auth0.users.has(ME), true)
})

// --- The normal case ---------------------------------------------------------

test('deletes every page of rounds, the profile and the user; others untouched', async (t) => {
  const s = setup(t)
  seed(s, ME, 257)
  seed(s, OTHER, 12)
  const res = await s.call('DELETE account')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { deleted: { rounds: 257, profile: true, identity: true } })
  assertErased(s)

  assert.equal(s.rounds.of(OTHER).length, 12)
  assert.equal(s.profile.of(OTHER).length, 1)
  assert.equal(s.auth0.users.has(OTHER), true)
  assert.equal((await s.call('GET sync/pull', { user: OTHER })).body.rounds.length, 12)
})

test('the audience is the tenant domain', async (t) => {
  const s = setup(t, { env: { ...MGMT, AUTH0_MGMT_DOMAIN: 'https://tenant.us.auth0.com/' } })
  assert.equal((await s.call('DELETE account')).status, 200)
  const sent = JSON.parse(s.auth0.calls[0].init.body)
  assert.equal(sent.audience, 'https://tenant.us.auth0.com/api/v2/')
  assert.equal(sent.grant_type, 'client_credentials')
})

test('an account that never synced can be deleted', async (t) => {
  const s = setup(t)
  const res = await s.call('DELETE account')
  assert.deepEqual(res.body, { deleted: { rounds: 0, profile: true, identity: true } })
})

test('the marker holds only the key, and outlives the longest possible token', async (t) => {
  const s = setup(t)
  let pending
  const remove = s.auth0.remove
  s.auth0.remove = (id) => {
    pending = marker(s, ME)
    return remove(id)
  }
  await s.call('DELETE account')
  const strip = ({ _etag, _ts, ...doc }) => doc
  const nowSeconds = Date.now() / 1000
  const base = { id: MARKER, userId: ME, type: 'account-deletion' }
  // No expiry while the user can still refresh a session.
  assert.deepEqual(strip(pending), { ...base, state: 'pending', ttl: -1 })
  const done = strip(marker(s, ME))
  const { completedAt, ...rest } = done
  assert.deepEqual(rest, { ...base, state: 'complete', ttl: 31 * 86_400 })
  assert.ok(Number.isInteger(completedAt) && Math.abs(completedAt - nowSeconds) <= 2)
  assert.ok(done.ttl > 2_592_000, "Auth0's maximum API access token lifetime")
})

// --- Each step failing, then a retry finishing -------------------------------

const boom = (code = 503) => Object.assign(new Error('boom'), { code })
/** Fail one matching operation once. */
function failOnce(container, match) {
  let armed = true
  container.before = async (...args) => {
    if (armed && match(...args)) {
      armed = false
      throw boom()
    }
  }
}
const respondOnce = (auth0, method, response) => {
  const real = auth0[method]
  auth0[method] = () => {
    auth0[method] = real
    return response()
  }
}

const FAILURES = {
  'token request 5xx': (s) => respondOnce(s.auth0, 'token', () => new Response('', { status: 500 })),
  'token request 429': (s) => respondOnce(s.auth0, 'token', () => new Response('', { status: 429 })),
  'writing the marker': (s) => failOnce(s.rounds, (op, id) => op === 'create' && id === MARKER),
  'listing rounds': (s) => failOnce(s.rounds, (op) => op === 'query'),
  'deleting the 150th round': (s) => failOnce(s.rounds, (op, id) => op === 'delete' && id === 'r149'),
  'deleting the profile': (s) => failOnce(s.profile, (op) => op === 'delete'),
  'deleting the user: 429': (s) =>
    respondOnce(s.auth0, 'remove', () => new Response('', { status: 429 })),
  'deleting the user: 500': (s) =>
    respondOnce(s.auth0, 'remove', () => new Response('', { status: 500 })),
  'deleting the user: network': (s) =>
    respondOnce(s.auth0, 'remove', () => {
      throw new Error(`connect failed for ${ME}`)
    }),
  'marking complete': (s) =>
    failOnce(s.rounds, (op, _id, doc) => op === 'replace' && doc.state === 'complete'),
}

for (const [step, arrange] of Object.entries(FAILURES)) {
  test(`502 then a retry finishes: ${step}`, async (t) => {
    const s = setup(t)
    seed(s, ME, 160)
    seed(s, OTHER, 5)
    arrange(s)
    const first = await s.call('DELETE account')
    assert.equal(first.status, 502)
    assert.equal(first.body.retryable, true)

    const retry = await s.call('DELETE account')
    assert.equal(retry.status, 200)
    assertErased(s)
    assert.equal(s.rounds.of(OTHER).length, 5)
    assert.doesNotMatch(
      s.logs.join() + JSON.stringify([first, retry]),
      /mgmt-SECRET|mgmt-TOKEN|email\|/,
    )
  })
}

test('repeating a finished deletion succeeds and leaves its marker alone', async (t) => {
  const s = setup(t)
  await s.call('DELETE account')
  const before = marker(s, ME)
  // As after a lost reply: same token, and even if the settings have since gone.
  for (const name of [null, ...Object.keys(MGMT)]) {
    if (name) delete process.env[name]
    const res = await s.call('DELETE account')
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, {
      deleted: { rounds: 0, profile: true, identity: true },
      alreadyDeleted: true,
    })
  }
  assert.deepEqual(marker(s, ME), before)
})

test('rounds already gone are tolerated, and no progress ends in a retryable error', async (t) => {
  const s = setup(t)
  seed(s, ME, 20)
  s.rounds.before = async (op, id) => {
    if (op === 'delete' && id === 'r3') s.rounds.docs.delete(`${ME}\nr3`)
  }
  const res = await s.call('DELETE account')
  assert.equal(res.body.deleted.rounds, 19)

  const stuck = setup(t)
  seed(stuck, ME, 1)
  stuck.rounds.before = async (op) => {
    if (op === 'delete') throw boom(404)
  }
  assert.equal((await stuck.call('DELETE account')).status, 502)
})

// --- The gate ----------------------------------------------------------------

const SYNC_CALLS = [
  ['POST sync/push', { rounds: [round('new')] }],
  ['GET sync/pull'],
  ['GET profile'],
  ['PUT profile', { name: 'Back again' }],
]

test('sync and profile answer 410 after deletion and store nothing', async (t) => {
  const s = setup(t)
  seed(s, ME, 3)
  await s.call('DELETE account')
  for (const [route, body] of SYNC_CALLS) {
    const res = await s.call(route, { body })
    assert.equal(res.status, 410, route)
    assert.equal(res.body.code, GONE_CODE)
    assert.equal(typeof res.body.error, 'string')
  }
  assertErased(s)
  // Another account is not gated.
  const other = await s.call('POST sync/push', { user: OTHER, body: { rounds: [round('new')] } })
  assert.equal(other.body.results[0].accepted, true)
})

test('410 also applies while a deletion is only partly done', async (t) => {
  const s = setup(t)
  s.auth0.remove = () => new Response('', { status: 500 })
  await s.call('DELETE account')
  assert.equal(marker(s, ME).state, 'pending')
  for (const [route, body] of SYNC_CALLS) {
    assert.equal((await s.call(route, { body })).status, 410, route)
  }
})

test('without a marker, sync and profile work as before', async (t) => {
  const s = setup(t)
  const push = await s.call('POST sync/push', { body: { rounds: [round('a')] } })
  assert.equal(push.body.results[0].accepted, true)
  assert.equal((await s.call('GET sync/pull')).body.rounds[0].id, 'a')
  assert.equal((await s.call('PUT profile', { body: { name: 'N' } })).body.profile.name, 'N')
  assert.equal((await s.call('GET profile')).body.profile.name, 'N')
})

test('push cannot store or overwrite the marker id', async (t) => {
  const s = setup(t)
  const fake = round(MARKER, { type: 'account-deletion', state: 'complete' })
  const res = await s.call('POST sync/push', { body: { rounds: [fake] } })
  assert.equal(res.body.results[0].invalid, true)
  assert.equal(marker(s, ME), undefined)
})

// --- The race ----------------------------------------------------------------

/** Run `during` once, at the first matching storage operation. */
function interleave(container, match, during) {
  let done = false
  container.before = async (...args) => {
    if (done || !match(...args)) return
    done = true
    await during()
  }
}

test('a whole deletion landing inside a push leaves nothing behind', async (t) => {
  const s = setup(t)
  seed(s, ME, 3)
  // The push has passed the gate and is about to write its second round.
  interleave(
    s.rounds,
    (op, id) => op === 'create' && id === 'n2',
    async () => assert.equal((await s.call('DELETE account')).status, 200),
  )
  const res = await s.call('POST sync/push', {
    body: { rounds: [round('n1'), round('n2'), round('n3')] },
  })
  assert.equal(res.status, 410)
  assertErased(s)
})

test('a push landing inside the deletion leaves nothing behind', async (t) => {
  const s = setup(t)
  seed(s, ME, 3)
  // The gate was passed before the marker; the writes land after the sweep.
  let pushed
  let release
  const held = new Promise((r) => (release = r))
  interleave(
    s.rounds,
    (op, id) => op === 'create' && id === 'late',
    () => held,
  )
  pushed = s.call('POST sync/push', { body: { rounds: [round('late')] } })
  await new Promise(setImmediate)
  const remove = s.auth0.remove
  s.auth0.remove = async (id) => {
    release()
    assert.equal((await pushed).status, 410)
    return remove(id)
  }
  assert.equal((await s.call('DELETE account')).status, 200)
  assertErased(s)
})

test('a profile save racing the deletion leaves nothing behind', async (t) => {
  const s = setup(t)
  interleave(
    s.profile,
    (op) => op === 'upsert',
    () => s.call('DELETE account'),
  )
  assert.equal((await s.call('PUT profile', { body: { name: 'Late' } })).status, 410)
  assertErased(s)
})

test('if the late clean-up fails the push is retryable, and the retry cleans up', async (t) => {
  const s = setup(t)
  let deleted = false
  let failed = false
  s.rounds.before = async (op) => {
    if (op === 'create' && !deleted) {
      deleted = true
      await s.call('DELETE account')
    } else if (op === 'query' && userRounds(s, ME).length > 0 && !failed) {
      failed = true
      throw boom()
    }
  }
  const body = { rounds: [round('late')] }
  assert.equal((await s.call('POST sync/push', { body })).status, 500)
  assert.equal(userRounds(s, ME).length, 1)
  assert.equal((await s.call('POST sync/push', { body })).status, 410)
  assertErased(s)
})

test('a write orphaned mid-deletion by a crashed push is caught by the last sweep', async (t) => {
  const s = setup(t)
  const remove = s.auth0.remove
  s.auth0.remove = (id) => {
    s.rounds.put({ ...round('orphan'), userId: ME, version: 1, serverTs: 1 })
    return remove(id)
  }
  const res = await s.call('DELETE account')
  assert.equal(res.body.deleted.rounds, 1)
  assertErased(s)
})

test('a write orphaned by a crashed push is removed by the next sync attempt', async (t) => {
  const s = setup(t)
  await s.call('DELETE account')
  s.rounds.put({ ...round('orphan'), userId: ME, version: 1, serverTs: 1 })
  assert.equal((await s.call('GET sync/pull')).status, 410)
  assertErased(s)
})

// --- Signing up again with the same user id ----------------------------------

/** Delete ME, then let them sign up again. */
async function returning(t, count = 3) {
  const s = setup(t)
  seed(s, ME, count)
  assert.equal((await s.call('DELETE account')).status, 200)
  s.auth0.users.add(ME)
  return s
}
const push = (s, iat, ...rounds) => s.call('POST sync/push', { iat, body: { rounds } })
const ids = (s) =>
  userRounds(s, ME)
    .map((d) => d.id)
    .sort()

test('a token issued after the deletion completed works normally', async (t) => {
  const s = await returning(t)
  const res = await push(s, NEW, round('mine'))
  assert.equal(res.body.results[0].accepted, true)
  const save = await s.call('PUT profile', { iat: NEW, body: { name: 'Me again' } })
  assert.equal(save.status, 200)
  assert.equal((await s.call('GET profile', { iat: NEW })).body.profile.name, 'Me again')
  const pulled = (await s.call('GET sync/pull', { iat: NEW })).body.rounds
  assert.deepEqual(
    pulled.map((r) => r.id),
    ['mine'],
  )
  assert.equal('tokenIat' in pulled[0], false)
})

test('only a valid iat strictly later than completedAt is let through', async (t) => {
  const s = await returning(t)
  const at = marker(s, ME).completedAt
  for (const iat of [at, at - 1, null, NaN, Infinity, String(NEW)]) {
    assert.equal((await s.call('GET sync/pull', { iat })).status, 410, String(iat))
  }
  assert.equal((await s.call('GET sync/pull', { iat: at + 1 })).status, 200)
})

test('while the deletion is unfinished even a later token gets 410', async (t) => {
  const s = setup(t)
  s.auth0.remove = () => new Response('', { status: 500 })
  await s.call('DELETE account')
  assert.equal((await s.call('GET sync/pull', { iat: NEW })).status, 410)
})

test("an old device's requests never remove a returning user's data", async (t) => {
  const s = await returning(t)
  // More than one page, so leftovers cannot hide behind new rounds either.
  await push(s, NEW, ...Array.from({ length: 100 }, (_, i) => round(`a${i}`)))
  await push(s, NEW, ...Array.from({ length: 50 }, (_, i) => round(`b${i}`)))
  await s.call('PUT profile', { iat: NEW, body: { name: 'Me again' } })
  s.rounds.put({ ...round('orphan'), userId: ME, version: 1, serverTs: 1, tokenIat: OLD })
  for (const [route, body] of SYNC_CALLS) {
    assert.equal((await s.call(route, { body })).status, 410)
  }
  assert.equal(userRounds(s, ME).length, 150)
  assert.equal(ids(s).includes('orphan'), false)
  assert.equal(s.profile.of(ME)[0].name, 'Me again')
})

test("an old device pressing delete does not touch the new account", async (t) => {
  const s = await returning(t)
  await push(s, NEW, round('mine'))
  assert.equal((await s.call('DELETE account')).status, 200)
  assert.deepEqual(ids(s), ['mine'])
  assert.equal(s.auth0.users.has(ME), true)
  assert.equal((await s.call('GET sync/pull', { iat: NEW })).status, 200)
})

test('a returning user can delete their new account too', async (t) => {
  const s = await returning(t)
  await push(s, NEW, round('mine'))
  const res = await s.call('DELETE account', { iat: NEW })
  assert.equal(res.body.deleted.rounds, 1)
  assertErased(s)
})

test("a returning user's push in the middle of an old device's sweep survives", async (t) => {
  for (const at of ['query', 'delete']) {
    const s = await returning(t)
    // The same round id: the phone still had the round and uploads it again.
    s.rounds.put({ ...round('same'), userId: ME, version: 7, serverTs: 1, tokenIat: OLD })
    interleave(
      s.rounds,
      (op) => op === at,
      async () => {
        const res = await push(s, NEW, round('same', { notes: 'new' }), round('other'))
        assert.deepEqual(
          res.body.results.map((r) => r.accepted),
          [true, true],
        )
      },
    )
    assert.equal((await s.call('GET sync/pull')).status, 410)
    assert.deepEqual(ids(s), ['other', 'same'], at)
    assert.equal(userRounds(s, ME).find((d) => d.id === 'same').notes, 'new')
  }
})

test('a leftover written mid-request is invisible to the new account, and replaceable', async (t) => {
  const s = await returning(t)
  const leftover = { ...round('x'), userId: ME, version: 4, serverTs: 1, tokenIat: OLD }
  interleave(
    s.rounds,
    (op, id) => op === 'read' && id === 'x',
    () => s.rounds.put(leftover),
  )
  const res = await push(s, NEW, round('x', { notes: 'new' }))
  assert.equal(res.body.results[0].accepted, true)
  assert.equal(res.body.results[0].version, 1)
  assert.equal(userRounds(s, ME)[0].notes, 'new')

  let queries = 0
  s.rounds.before = async (op) => {
    if (op === 'query' && ++queries === 2) s.rounds.put({ ...leftover, id: 'y' })
  }
  const pulled = await s.call('GET sync/pull', { iat: NEW })
  assert.deepEqual(
    pulled.body.rounds.map((r) => r.id),
    ['x'],
  )
})

test('an old push that outlives deletion and re-signup cannot take over a new round', async (t) => {
  const s = setup(t)
  seed(s, ME, 1)
  interleave(
    s.rounds,
    (op, id) => op === 'read' && id === 'mine',
    async () => {
      await s.call('DELETE account')
      s.auth0.users.add(ME)
      await push(s, NEW, round('mine', { notes: 'new' }))
    },
  )
  // Its base version matches, so version rules alone would accept it.
  const res = await push(s, OLD, round('mine', { version: 1, notes: 'old' }))
  assert.equal(res.status, 410)
  assert.equal(userRounds(s, ME)[0].notes, 'new')
})

test('a slow duplicate deletion cannot harm an account created meanwhile', async (t) => {
  const stages = {
    'before its first sweep': (s) => [s.rounds, (op) => op === 'query'],
    'while deleting': (s) => [s.rounds, (op, id) => op === 'delete' && id === 'r0'],
    'before the identity': (s) => [s.profile, (op) => op === 'delete'],
  }
  for (const [stage, where] of Object.entries(stages)) {
    const s = setup(t)
    seed(s, ME, 3)
    interleave(...where(s), async () => {
      await s.call('DELETE account')
      s.auth0.users.add(ME)
      await push(s, NEW, round('mine'))
    })
    assert.equal((await s.call('DELETE account')).status, 200, stage)
    assert.deepEqual(ids(s), ['mine'], stage)
    assert.equal(s.auth0.users.has(ME), true, stage)
    assert.equal((await s.call('GET sync/pull', { iat: NEW })).status, 200, stage)
  }
})

test('devices with older and newer tokens share rounds as before without a marker', async (t) => {
  const s = setup(t)
  await push(s, NEW, round('a'))
  const res = await push(s, OLD, round('a', { version: 1 }))
  assert.equal(res.body.results[0].accepted, true)
  assert.equal(res.body.results[0].version, 2)
})

// --- Deletions nobody comes back to finish -----------------------------------

/** Make ME's marker look untouched for an hour. */
const age = (s) => {
  marker(s, ME)._ts -= 3600
}
const otherSyncs = (s) => s.call('GET sync/pull', { user: OTHER })

test('once the identity is gone the marker expires, even if the last sweep fails', async (t) => {
  const s = setup(t)
  seed(s, ME, 3)
  const remove = s.auth0.remove
  s.auth0.remove = (id) => {
    failOnce(s.rounds, (op) => op === 'query')
    return remove(id)
  }
  assert.equal((await s.call('DELETE account')).status, 502)
  assert.equal(s.auth0.users.has(ME), false)
  assert.equal(marker(s, ME).state, 'complete')
  assert.equal(marker(s, ME).ttl, 31 * 86_400)
  assert.equal((await s.call('DELETE account')).status, 200)
  assertErased(s)
})

for (const [step, arrange] of Object.entries(FAILURES)) {
  test(`never retried, finished by other traffic: ${step}`, async (t) => {
    const s = setup(t)
    seed(s, ME, 160)
    seed(s, OTHER, 5)
    arrange(s)
    assert.equal((await s.call('DELETE account')).status, 502)
    if (!marker(s, ME)) {
      // Failed before anything was deleted, so nothing is half done either.
      assert.equal(userRounds(s, ME).length, 160)
      return
    }
    // Unfinished: no expiry, so nothing can come back however long it takes.
    assert.equal(marker(s, ME).ttl, -1)
    assert.equal((await push(s, NEW, round('back'))).status, 410)

    t.mock.method(Date, 'now', () => (NEW + 60) * 1000) // over an hour later
    assert.equal((await otherSyncs(s)).status, 200)
    assertErased(s)
    assert.equal(marker(s, ME).ttl, 31 * 86_400)
    assert.equal(s.rounds.of(OTHER).length, 5)
    assert.equal(s.auth0.users.has(OTHER), true)
  })
}

test('the finisher leaves recent deletions alone and looks at most once an hour', async (t) => {
  const s = setup(t)
  s.rounds.put({ id: MARKER, userId: ME, type: 'account-deletion', state: 'pending', ttl: -1 })
  await otherSyncs(s)
  assert.equal(marker(s, ME).state, 'pending')
  age(s)
  await otherSyncs(s)
  assert.equal(marker(s, ME).state, 'pending')
  const real = Date.now()
  t.mock.method(Date, 'now', () => real + 3_600_001)
  await otherSyncs(s)
  assertErased(s)
})

test('a failing finisher never fails the request it rides on', async (t) => {
  const s = setup(t)
  s.rounds.put({ id: MARKER, userId: ME, type: 'account-deletion', state: 'pending', ttl: -1 })
  age(s)
  s.auth0.token = () => new Response('', { status: 401 })
  assert.equal((await otherSyncs(s)).status, 200)
  assert.equal(marker(s, ME).state, 'pending')
  assert.match(s.logs.join(), /unfinished/i)
  assert.doesNotMatch(s.logs.join(), /email\|/)
})

test('settings lost half way do not claim that nothing was deleted', async (t) => {
  const s = setup(t)
  seed(s, ME, 3)
  respondOnce(s.auth0, 'remove', () => new Response('', { status: 500 }))
  await s.call('DELETE account')
  delete process.env.AUTH0_MGMT_CLIENT_SECRET
  const res = await s.call('DELETE account')
  assert.equal(res.status, 502)
  assert.equal(res.body.retryable, true)
  assert.doesNotMatch(res.body.error, /Nothing was deleted/)
})
