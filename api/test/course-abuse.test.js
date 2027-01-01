'use strict'

/** Cheap ways to use up the supplier allowance. Nothing here touches the network. */

const test = require('node:test')
const assert = require('node:assert/strict')
const { createCourseLookup } = require('../src/course-lookup')
const { createCourseStore } = require('../src/course-store')
const { hashIp } = require('../src/share-store')
const { clientIp } = require('../src/share-request')

const context = { error() {}, warn() {}, log() {} }

function setup(env = {}) {
  const calls = []
  const clock = { t: Date.UTC(2027, 0, 1, 12) }
  const upstream = { status: 200 }
  const now = () => clock.t
  const lookup = createCourseLookup({
    env: { GOLF_API_KEY: 'k', ...env },
    now,
    store: createCourseStore({ getContainer: () => null, now }),
    fetchImpl: async (url) => {
      calls.push(url)
      return { status: upstream.status, text: async () => '{"courses":[],"course":{"id":"a"}}' }
    },
  })
  const search = (value, ip) => lookup.lookup({ kind: 'search', value, ip, context })
  const course = (value, ip = null) => lookup.lookup({ kind: 'course', value, ip, context })
  return { search, course, calls, clock, upstream }
}

test('rotating IPv6 addresses inside one /64 does not reset the caller limit', async () => {
  const s = setup({ GOLF_API_IP_DAILY_LIMIT: '2' })
  for (let i = 1; i <= 50; i++) await s.search(`q${i}`, `2001:db8:12:34::${i.toString(16)}`)
  await s.search('long form', '2001:0DB8:0012:0034:aaaa:bbbb:cccc:dddd')
  assert.equal(s.calls.length, 2)
  // A different network still gets its own allowance.
  assert.equal((await s.search('other', '2001:db8:12:35::1')).status, 200)
})

test('IPv4 callers, plain or IPv4-mapped, are still counted one by one', () => {
  assert.notEqual(hashIp('::ffff:1.2.3.4'), hashIp('::ffff:5.6.7.8'))
  assert.equal(hashIp('::ffff:1.2.3.4'), hashIp('1.2.3.4'))
  assert.notEqual(hashIp('1.2.3.4'), hashIp('1.2.3.5'))
})

test('a course the supplier does not have is only asked about once a day', async () => {
  const s = setup()
  s.upstream.status = 404
  for (let i = 0; i < 10; i++) assert.equal((await s.course('gone', `9.9.9.${i}`)).status, 404)
  assert.equal(s.calls.length, 1)

  s.clock.t += 86_400_000
  s.upstream.status = 200
  assert.equal((await s.course('gone')).status, 200)
  assert.equal(s.calls.length, 2)
})

test('the share limit counts the platform-recorded address, not a forged one', () => {
  const headers = new Headers({
    'x-forwarded-for': '6.6.6.6, 204.111.129.146:35411, 40.70.146.140:23559',
  })
  assert.equal(clientIp({ headers }), '204.111.129.146')
})
