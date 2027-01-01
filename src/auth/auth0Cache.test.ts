import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetSignIn, moveSignIn, mustAskForEmail, signedInAccount } from '@/db/accountRepo'
import { db } from '@/db/db'
import type { Round } from '@/db/types'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { roundFromSeed } from '@/domain/watchLink'
import { createAuth0Cache, isReturnFromAuth0 } from './auth0Cache'

const USER = '@@auth0spajs@@::web::@@user@@'
const TOKENS = '@@auth0spajs@@::web::api::openid'
const user = (sub: string) => ({ id_token: 't', decodedToken: { user: { sub, email: `${sub}@x` } } })
const NOON = Date.parse('2026-06-01T12:00:00.000Z')
const tokens = (n: string) => ({
  body: { refresh_token: n, expires_in: 3600 },
  expiresAt: NOON / 1000 + 3600,
})

beforeEach(async () => {
  await db.linkState.clear()
  await db.rounds.clear()
})

describe('a page whose account is no longer the one signed in', () => {
  const stored = async (key: string) =>
    JSON.parse((await db.linkState.get(`auth0:${key}`))?.value ?? 'null')

  it('can neither use nor change the other person’s sign-in', async () => {
    await createAuth0Cache(true).set(USER, user('a'))
    const page = createAuth0Cache(false)
    expect(await page.get(USER)).toEqual(user('a'))

    const other = createAuth0Cache(true)
    await other.set(USER, user('b'))
    await other.set(TOKENS, tokens('b'))

    expect(await page.get(TOKENS)).toBeUndefined()
    await page.set(USER, user('a')) // a renewal that finishes late
    await page.set(TOKENS, tokens('a'))
    await page.remove(TOKENS)
    await page.remove(USER)
    expect(await stored(TOKENS)).toEqual(tokens('b'))
    expect((await signedInAccount())?.userId).toBe('b')
  })

  it('works again once its own account is back', async () => {
    const page = createAuth0Cache(true)
    await page.set(USER, user('a'))
    await createAuth0Cache(true).set(USER, user('b'))
    await createAuth0Cache(true).set(USER, user('a'))
    await page.set(TOKENS, tokens('a'))
    expect(await page.get(TOKENS)).toEqual(tokens('a'))
  })
})

it('does not ask for an email when storage cannot be read, rather than failing', async () => {
  const get = vi.spyOn(db.linkState, 'get').mockRejectedValue(new Error('blocked'))
  try {
    expect(await mustAskForEmail()).toBe(false)
  } finally {
    get.mockRestore()
  }
})

describe('the Auth0 SDK’s cache', () => {
  it('records the account with the sign-in, and a new page finds both', async () => {
    const cache = createAuth0Cache(true)
    await cache.set(USER, user('a'))
    await cache.set(TOKENS, tokens('1'))
    expect(await signedInAccount()).toEqual({ userId: 'a', email: 'a@x' })
    const next = createAuth0Cache(false)
    expect(await next.get(TOKENS)).toEqual(tokens('1'))
    expect((await next.allKeys!()).sort()).toEqual([USER, TOKENS].sort())
    await next.set(TOKENS, tokens('2')) // renewal
    expect(await next.get(TOKENS)).toEqual(tokens('2'))
  })

  it('refuses a renewal that finishes after signing out', async () => {
    const cache = createAuth0Cache(true)
    await cache.set(USER, user('a'))
    await forgetSignIn()
    await cache.set(USER, user('a'))
    await cache.set(TOKENS, tokens('2'))
    expect(await cache.allKeys!()).toEqual([])
    expect(await signedInAccount()).toBeNull()
    expect(await mustAskForEmail()).toBe(true)
  })

  it('lets someone else sign in over an account whose sign-in had died', async () => {
    await createAuth0Cache(true).set(USER, user('a'))
    const cache = createAuth0Cache(true)
    await cache.remove(USER) // the SDK, on seeing a different user
    await cache.set(USER, user('b'))
    expect((await signedInAccount())?.userId).toBe('b')
    expect(await mustAskForEmail()).toBe(false)
  })

  it('knows when a page load is a sign-in coming back', () => {
    expect(isReturnFromAuth0('?code=a&state=b')).toBe(true)
    expect(isReturnFromAuth0('?error=a&state=b')).toBe(false)
    expect(isReturnFromAuth0('')).toBe(false)
  })
})

it.each([
  ['a live token', { refresh_token: '1', expires_in: 3600 }, ['after', 'later'], ['before']],
  // What the SDK leaves of one that has expired.
  ['an expired token', { refresh_token: '1' }, ['later'], ['after', 'before']],
])('moves what an earlier version kept in localStorage, once: %s', async (_name, body, theirs, unknown) => {
  const old: Record<string, string> = {
    [USER]: JSON.stringify(user('a')),
    [TOKENS]: JSON.stringify({ ...tokens('1'), body }),
    'golftrax.accountDeletion': '{"userId":"a","choice":"keep"}',
    'golftrax.sync.account': '{"userId":"a","email":"a@x"}',
    unrelated: 'x',
  }
  const storage = Object.defineProperties({ ...old } as Record<string, unknown>, {
    getItem: { value: (k: string) => (storage[k] as string) ?? null },
    removeItem: { value: (k: string) => delete storage[k] },
  })
  const round = (id: string, date: string, over: Partial<Round> = {}): Round => ({
    ...roundFromSeed(VECTOR_SEED, date),
    id,
    date,
    dirty: 1,
    owner: 'local',
    ...over,
  })
  await db.rounds.bulkAdd([
    round('before', '2026-06-01T11:59:00.000Z'),
    round('after', '2026-06-01T12:01:00.000Z'),
    round('later', '2026-06-01T14:00:00.000Z'),
    round('other', '2026-06-01T12:01:00.000Z', { owner: 'b' }),
  ])
  const had = globalThis.localStorage
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  try {
    await moveSignIn()
    expect(Object.keys(storage)).toEqual(['unrelated'])
    expect((await signedInAccount())?.userId).toBe('a')
    // Made since a token was last issued to this person, so certainly theirs. The
    // one from before could be anybody's.
    const ownedBy = async (owner: string) =>
      (await db.rounds.toArray()).filter((r) => r.owner === owner).map((r) => r.id)
    expect(await ownedBy('a')).toEqual(theirs)
    expect(await ownedBy('local')).toEqual(unknown)
    expect(await ownedBy('b')).toEqual(['other'])
    expect(await createAuth0Cache(false).get(TOKENS)).toEqual({ ...tokens('1'), body })
    expect((await db.linkState.get('deletion'))?.value).toBe(old['golftrax.accountDeletion'])
    await forgetSignIn()
    Object.assign(storage, old) // the removal never reached the disk
    await moveSignIn()
    expect(await signedInAccount()).toBeNull()
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: had, configurable: true })
  }
})

describe('a sign-in made by old code after the move (a rollback, or an old tab)', () => {
  const at = Date.parse('2026-06-01T13:00:00.000Z') // when the move happened
  const entry = (issued: string, expiresIn = 86_400, stripped = false) =>
    JSON.stringify({
      body: { refresh_token: issued, ...(stripped ? {} : { expires_in: expiresIn }) },
      expiresAt: Date.parse(issued) / 1000 + expiresIn,
    })
  async function move(old: Record<string, string>) {
    const storage = Object.defineProperties({ ...old } as Record<string, unknown>, {
      getItem: { value: (k: string) => (storage[k] as string) ?? null },
      removeItem: { value: (k: string) => delete storage[k] },
    })
    vi.stubGlobal('localStorage', storage)
    await moveSignIn()
    vi.unstubAllGlobals()
    expect(Object.keys(storage)).toEqual([])
  }
  const who = async () => (await signedInAccount())?.userId ?? null

  beforeEach(async () => {
    await createAuth0Cache(true).set(USER, user('a'))
    await db.linkState.put({ id: 'auth0:@@auth0spajs@@::web::old', value: '{}', at })
    await db.linkState.put({ id: 'signInMoved', value: '1', at })
  })

  it.each([
    ['later', entry('2026-06-01T13:05:00.000Z'), 'b'],
    ['later, and since expired', entry('2026-06-01T13:05:00.000Z', 86_400, true), 'b'],
    ['earlier', entry('2026-06-01T12:55:00.000Z'), 'a'],
    // The SDK strips a token up to a minute before it expires.
    ['earlier, and expiring as it was moved', entry('2026-05-31T13:00:30.000Z', 86_400, true), 'a'],
  ])('issued %s', async (_name, token, expected) => {
    await move({ [USER]: JSON.stringify(user('b')), [TOKENS]: token })
    expect(await who()).toBe(expected)
    const keys = (await createAuth0Cache(false).allKeys!()).sort()
    expect(keys.includes('@@auth0spajs@@::web::old')).toBe(expected === 'a')
  })

  it('cannot return once signed out of, or after a newer sign-in', async () => {
    const old = { [USER]: JSON.stringify(user('b')), [TOKENS]: entry('2026-06-01T13:05:00.000Z') }
    await move(old)
    await forgetSignIn()
    await move(old) // its removal never reached the disk
    expect(await who()).toBeNull()
    await createAuth0Cache(true).set(USER, user('c'))
    await move(old)
    expect(await who()).toBe('c')
  })
})
