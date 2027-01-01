'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

/**
 * The race argument in account-delete.js needs the real SDK to send back the
 * session token of its own last write on the marker read and the sweep query.
 * By default it silently does not, so this checks the actual HTTP requests
 * against a minimal local stand-in for Cosmos (loopback only).
 */
test('marker read and sweep carry the session token of the preceding write', async (t) => {
  const TOKEN = '0:-1#42'
  const seen = []
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const send = (status, body, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers })
        res.end(JSON.stringify(body))
      }
      const session = {
        'x-ms-session-token': TOKEN,
        'x-ms-alt-content-path': 'dbs/golftrax/colls/rounds',
        'x-ms-content-path': 'AAAAAAAAAAA=', // 8-byte container resource id
      }
      if (req.url === '/') {
        const loc = [{ name: 'local', databaseAccountEndpoint: endpoint }]
        return send(200, { writableLocations: loc, readableLocations: loc })
      }
      if (req.url.endsWith('/pkranges')) {
        return send(200, {
          PartitionKeyRanges: [{ id: '0', minInclusive: '', maxExclusive: 'FF' }],
        })
      }
      if (req.url.endsWith('/colls/rounds')) {
        return send(200, {
          id: 'rounds',
          _rid: 'AAAAAAAAAAA=',
          partitionKey: { paths: ['/userId'], kind: 'Hash', version: 2 },
        })
      }
      const isQuery = req.headers['x-ms-documentdb-isquery'] === 'true'
      const kind = isQuery ? 'sweep' : req.method === 'GET' ? 'marker read' : 'write'
      seen.push([kind, req.headers['x-ms-session-token']])
      if (kind === 'write') return send(201, { id: 'x' }, session)
      if (kind === 'sweep') return send(200, { Documents: [], _count: 0 }, session)
      return send(404, { code: 'NotFound' }, session)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}/`

  const saved = { ...process.env }
  t.after(() => {
    process.env = saved
    server.closeAllConnections()
    server.close()
  })
  Object.assign(process.env, {
    COSMOS_ENDPOINT: endpoint,
    COSMOS_KEY: Buffer.from('local-test').toString('base64'),
    COSMOS_DATABASE: 'golftrax',
  })

  const { accountStore } = require('../src/account-store')
  const { pendingMarker } = require('../src/account-delete')
  await accountStore.writeMarker(pendingMarker('email|me'))
  assert.deepEqual(await accountStore.listRounds('email|me', 100, null), [])
  assert.equal(await accountStore.readMarker('email|me'), null)

  assert.deepEqual(
    seen.filter(([kind]) => kind !== 'write'),
    [
      ['sweep', TOKEN],
      ['marker read', TOKEN],
    ],
  )
})
