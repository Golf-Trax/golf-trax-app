/**
 * One browser, two tabs. Whatever this tab remembers, the account on disk is who is
 * signed in, and another tab can change it at any moment.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saveDeletionIntent } from './deletionIntent'
import { db } from '@/db/db'
import { deleteRound } from '@/db/roundsRepo'
import { enterHoleScore } from '@/db/scoreRepo'
import type { Round } from '@/db/types'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { roundFromSeed } from '@/domain/watchLink'
import { signInAs } from '@/test/account'
import { deleteAccount } from './accountDeletion'
import { settleOtherAccounts } from './otherAccounts'
import { checkSignOut } from './signOut'
import { prepareMerge, sync } from './syncClient'

const A = 'email|a'
const B = 'email|b'
const jwt = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`
const round = (over: Partial<Round> = {}): Round => ({
  ...roundFromSeed(VECTOR_SEED, '2026-06-01T12:00:00.000Z'),
  status: 'complete',
  owner: A,
  dirty: 1,
  ...over,
})
/** Another tab signs out: this one's `cancelSync` is never called. */
async function signOutElsewhere() {
  await db.rounds.filter((r) => r.owner !== 'local').delete()
  await db.syncState.put({ id: 'sync', userId: null, lastPulledTs: 0 })
  await db.linkState.delete('account')
}

type Answer = (body: { rounds: Round[] }) => unknown
let push: Answer
let pull: (since: string) => unknown
const fetched = vi.fn()

const accept: Answer = ({ rounds }) => ({
  results: rounds.map((r) => ({ id: r.id, accepted: true, version: 1 })),
})
const refuse: Answer = ({ rounds }) => ({
  results: rounds.map((r) => ({ id: r.id, accepted: false, invalid: true })),
})

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
  await signInAs(A)
  push = accept
  pull = () => ({ rounds: [], maxTs: 5, hasMore: false })
  fetched.mockReset()
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    fetched(url, init?.method)
    if (init?.method === 'DELETE') return Response.json({ deleted: { identity: true } })
    return Response.json(
      url.includes('/push')
        ? await push(JSON.parse(String(init?.body)))
        : await pull(new URL(url, 'http://x').searchParams.get('since') ?? ''),
    )
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('a token that is not this account’s', () => {
  it.each([
    ['opaque, with someone else signed in', B, 'opaque'],
    ['opaque, with nobody signed in', null, 'opaque'],
    ['readable and someone else’s', A, jwt(B)],
  ])('is never used to sync: %s', async (_name, signedIn, token) => {
    await db.rounds.add(round())
    if (signedIn) await signInAs(signedIn)
    else await db.linkState.delete('account')
    expect(await sync(async () => token, A)).toBe('paused')
    expect(fetched).not.toHaveBeenCalled()
    expect(await db.rounds.get(VECTOR_SEED.id)).toMatchObject({ owner: A, dirty: 1 })
  })

  it('is judged by who is signed in once it arrives', async () => {
    await db.rounds.add(round())
    const token = async () => {
      await signInAs(B)
      return 'opaque'
    }
    expect(await sync(token, A)).toBe('paused')
    expect(fetched).not.toHaveBeenCalled()
  })

  it('never deletes the other account', async () => {
    await signInAs(B)
    const account = { userId: A, getToken: async () => 'opaque', endSession: async () => {} }
    expect(await deleteAccount(account, 'keep')).toMatchObject({ ok: false })
    expect(fetched).not.toHaveBeenCalled()
  })

  it('is used when it is this account’s', async () => {
    await db.rounds.add(round())
    expect(await sync(async () => jwt(A), A)).toBe('synced')
  })
})

describe('signing out in another tab', () => {
  const gone = async () => {
    expect(await db.rounds.count()).toBe(0)
    expect(await db.syncState.get('sync')).toMatchObject({ userId: null, lastPulledTs: 0 })
  }

  it('stops rounds being pulled back', async () => {
    pull = async () => {
      await signOutElsewhere()
      return { rounds: [{ ...round(), version: 2 }], maxTs: 5, hasMore: false }
    }
    expect(await sync(async () => 't', A)).toBe('paused')
    await gone()
  })

  it('stops a resync', async () => {
    await db.syncState.put({ id: 'sync', userId: A, lastPulledTs: 3 })
    pull = async () => {
      await signOutElsewhere()
      return { resync: true }
    }
    expect(await sync(async () => 't', A)).toBe('paused')
    await gone()
  })

  it('stops a local round being adopted by a push answer', async () => {
    await db.rounds.add(round({ owner: 'local' }))
    push = async (body) => {
      await signOutElsewhere()
      await db.rounds.put(round({ owner: 'local' })) // restored from a backup, say
      return accept(body)
    }
    expect(await sync(async () => 't', A)).toBe('paused')
    expect(await db.rounds.get(VECTOR_SEED.id)).toMatchObject({ owner: 'local', dirty: 1 })
  })

  it('stops reclaiming, and keeps the unfinished deletion', async () => {
    await saveDeletionIntent(A, 'keep')
    await db.rounds.add(round({ version: 4, dirty: 0 }))
    // Changes hands after the last page is stored, before the reclaim.
    const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>
    const spy = vi.spyOn(db, 'transaction').mockImplementation((async (...args: unknown[]) => {
      const result = await transaction(...args)
      if ((await db.syncState.get('sync'))?.lastPulledTs === 5) await signInAs(B)
      return result
    }) as never)
    try {
      expect(await sync(async () => 't', A)).toBe('paused')
    } finally {
      spy.mockRestore()
    }
    expect(await db.rounds.get(VECTOR_SEED.id)).toMatchObject({ owner: A, version: 4 })
    expect(await db.linkState.get('deletion')).toBeDefined()
  })
})

describe('a round the server refuses', () => {
  const pushes = () => fetched.mock.calls.filter(([url]) => String(url).includes('/push')).length
  const account = { userId: A, getToken: async () => 't', endSession: async () => {} }

  it('is offered once a session, and again in the next', async () => {
    push = refuse
    await db.rounds.add(round({ owner: 'local' }))
    await prepareMerge(A)
    await sync(async () => 't', A)
    await prepareMerge(A) // moving between screens does this
    await sync(async () => 't', A)
    expect(pushes()).toBe(1)

    vi.resetModules()
    const next = await import('./syncClient')
    push = accept
    await next.prepareMerge(A)
    await next.sync(async () => 't', A)
    expect(await db.rounds.get(VECTOR_SEED.id)).toMatchObject({ owner: A, version: 1, dirty: 0 })
  })

  it('is offered again when edited, and leaves other rounds alone', async () => {
    await db.rounds.bulkAdd([
      round({ id: 'deleted', dirty: 0, deletedAt: '2026-06-02T00:00:00.000Z' }),
      round({ id: 'draft', dirty: 0, status: 'draft' }),
      round({ id: 'saved', dirty: 0, version: 2 }),
      round({ id: 'theirs', dirty: 0, owner: B }),
      round({ id: 'mine', dirty: 0 }),
    ])
    await prepareMerge(A)
    expect(await db.rounds.where('dirty').equals(1).primaryKeys()).toEqual(['mine'])
  })

  it('is counted apart at sign-out, since no signal will save it', async () => {
    push = refuse
    await db.rounds.add(round())
    expect(await checkSignOut(account)).toMatchObject({ unsaved: 0, refused: 1, inProgress: 0 })
  })

  describe('when it already has an older copy', () => {
    const held = () => db.rounds.get(VECTOR_SEED.id)
    beforeEach(async () => {
      push = refuse
      await db.rounds.add(round({ version: 2, notes: 'edited' }))
      await sync(async () => 't', A)
    })

    it('warns at sign-out that the edit would be lost', async () => {
      expect(await held()).toMatchObject({ dirty: 0, version: 2, notes: 'edited' })
      expect(await checkSignOut(account)).toMatchObject({ unsaved: 0, refused: 1 })
    })

    it('keeps the edit through a resync and a change of person', async () => {
      pull = (since) =>
        since === '0' ? { rounds: [], maxTs: 9, hasMore: false } : { resync: true }
      await sync(async () => 't', A)
      await settleOtherAccounts(B, 'b@test.com')
      expect(await held()).toMatchObject({ notes: 'edited' })
    })

    it('keeps offering a delete that was refused too, and calls it that at sign-out', async () => {
      await deleteRound(VECTOR_SEED.id)
      await sync(async () => 't', A)
      expect(await held()).toMatchObject({ dirty: 0, refused: 1, version: 2 })
      expect(await checkSignOut(account)).toMatchObject({ unsaved: 0, refused: 0, refusedDeletes: 1 })
      vi.resetModules()
      const next = await import('./syncClient')
      push = ({ rounds }) => ({
        results: rounds.map((r) => ({ id: r.id, accepted: true, version: 3 })),
      })
      await next.prepareMerge(A)
      await next.sync(async () => 't', A)
      const after = await held()
      expect(after).toMatchObject({ dirty: 0, version: 3 })
      expect(after?.deletedAt).toBeDefined()
      expect(await checkSignOut(account)).toMatchObject({ refusedDeletes: 0, unsentDeletes: 0 })
    })

    it('merges rather than loses its scores when another device saves the round', async () => {
      await enterHoleScore(VECTOR_SEED.id, 1, { score: 7 })
      await sync(async () => 't', A) // refused again
      pull = () => ({ rounds: [{ ...round(), version: 3 }], maxTs: 9, hasMore: false })
      await sync(async () => 't', A)
      expect((await held())?.holes[0].score).toBe(7)
    })

    it('offers it again next session, never sends the marker, and forgets it once saved', async () => {
      vi.resetModules()
      const next = await import('./syncClient')
      let sent: Round[] = []
      push = (body) => {
        sent = body.rounds
        return accept(body)
      }
      await next.prepareMerge(A)
      await next.sync(async () => 't', A)
      expect(sent).toHaveLength(1)
      expect(sent[0]).not.toHaveProperty('refused')
      expect(await held()).not.toHaveProperty('refused')
      expect(await checkSignOut(account)).toMatchObject({ unsaved: 0, refused: 0 })
    })
  })
})
