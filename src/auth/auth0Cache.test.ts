import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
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
