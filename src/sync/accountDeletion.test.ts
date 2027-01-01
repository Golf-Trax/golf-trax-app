import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import type { Round } from '@/db/types'
import { deleteAccount, handleAccountDeleted, type AccountHandle } from './accountDeletion'
import { allowSync, clearSyncContext, setSyncContext, triggerSync } from './controller'
import { readDeletionIntent, saveDeletionIntent } from './deletionIntent'
import { clearAccountRounds, sync } from './syncClient'
import { useSyncStore } from './syncStore'

const USER = 'email|1'
let calls: string[]
let answers: Record<string, () => Response | Promise<Response>>
let endSession: ReturnType<typeof vi.fn<() => Promise<void>>>
let account: AccountHandle
let token: string | null

const deleted = () => Response.json({ deleted: { rounds: 2, profile: true, identity: true } })
const gone = () => Response.json({ code: 'account_deleted' }, { status: 410 })
const emptyPull = () => Response.json({ rounds: [], maxTs: 0, hasMore: false })

function round(id: string, over: Partial<Round> = {}): Round {
  return {
    id,
    courseId: '1',
    courseName: 'Pine',
    clubName: 'Pine',
    gender: 'male',
    teeName: 'Blue',
    roundLength: '18',
    status: 'complete',
    date: '2026-07-01T00:00:00.000Z',
    holes: [{ holeNumber: 1, par: 4, handicap: 1, yardage: 400, score: 5 }],
    updatedAt: '2026-07-01T00:00:00.000Z',
    dirty: 0,
    owner: USER,
    version: 3,
    serverUpdatedAt: '2026-07-01T00:00:00.000Z',
    ...over,
  }
}

const share = (id: string) => ({
  id,
  shareId: `s-${id}`,
  url: '',
  imageUrl: '',
  revokeToken: `tok-${id}`,
  createdAt: '',
})

async function snapshot() {
  return JSON.stringify([await db.rounds.toArray(), await db.syncState.toArray()])
}

beforeEach(async () => {
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
    removeItem: (k: string) => void saved.delete(k),
  })
  vi.stubGlobal('navigator', { onLine: true })
  calls = []
  answers = {
    'DELETE /api/account': deleted,
    'GET /api/sync/pull': emptyPull,
    'POST /api/sync/push': () => Response.json({ results: [] }),
  }
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url.split('?')[0]}`
    calls.push(key)
    const answer = answers[key]
    if (answer) return answer()
    if (key.startsWith('DELETE /api/share/')) return Response.json({ revoked: true })
    throw new Error(`unexpected ${key}`)
  })
  token = 'tok'
  endSession = vi.fn(async () => {})
  account = { userId: USER, getToken: async () => token, endSession }
  useSyncStore.setState({ status: 'synced', notice: null })
  await Promise.all(db.tables.map((t) => t.clear()))
  await db.rounds.bulkAdd([
    round('synced'),
    round('edited', { dirty: 1 }),
    round('tombstone', { dirty: 1, deletedAt: '2026-07-02T00:00:00.000Z' }),
    round('mine', { owner: 'local', version: undefined, serverUpdatedAt: undefined }),
    round('draft', { owner: 'local', status: 'draft', dirty: 1, version: undefined }),
  ])
  await db.syncState.put({ id: 'sync', userId: USER, lastPulledTs: 9 })
  await db.shares.bulkAdd([share('synced'), share('mine')])
})

afterEach(() => {
  clearSyncContext()
  allowSync(USER)
  vi.unstubAllGlobals()
})

describe('deleteAccount', () => {
  it('takes links down first, then keeps rounds as an ordinary local library', async () => {
    expect(await deleteAccount(account, 'keep')).toEqual({ ok: true })
    expect(calls).toEqual([
      'DELETE /api/share/s-mine',
      'DELETE /api/share/s-synced',
      'DELETE /api/account',
    ])
    const rounds = await db.rounds.toArray()
    expect(rounds.map((r) => r.id).sort()).toEqual(['draft', 'edited', 'mine', 'synced'])
    for (const r of rounds) {
      expect(r.owner).toBe('local')
      expect(r.version).toBeUndefined()
      expect(r.serverUpdatedAt).toBeUndefined()
    }
    expect(await db.syncState.get('sync')).toMatchObject({ userId: null, lastPulledTs: 0 })
    expect(await db.shares.count()).toBe(0)
    expect(endSession).toHaveBeenCalledOnce()
    expect(readDeletionIntent(USER)).toBeNull()
    expect(useSyncStore.getState().notice).toMatch(/has been deleted.*still here/)
  })

  it('erases every round when asked, and a watch cannot bring them back', async () => {
    await deleteAccount(account, 'erase')
    expect(await db.rounds.count()).toBe(0)
    expect(await db.linkState.get('gone:synced')).toBeDefined()
  })

  it.each([
    ['502', () => Response.json({ retryable: true }, { status: 502 }), /couldn’t finish/, false],
    ['no answer', () => Promise.reject(new TypeError('x')), /didn’t hear back/, false],
    ['a stray page', () => new Response('<html>'), /didn’t hear back/, false],
    ['503', () => Response.json({}, { status: 503 }), /isn’t available/, true],
    ['401', () => Response.json({}, { status: 401 }), /not deleted/, true],
  ])('changes no rounds on %s', async (_name, answer, message, syncResumes) => {
    answers['DELETE /api/account'] = answer
    // No context yet, so a resumed sync can't touch the rounds being compared.
    const before = await snapshot()
    const result = await deleteAccount(account, 'erase')
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(message) })
    expect(await snapshot()).toBe(before)
    expect(endSession).not.toHaveBeenCalled()

    calls = []
    setSyncContext(account.getToken, USER)
    triggerSync()
    await new Promise((r) => setTimeout(r, 20))
    expect(calls.length > 0).toBe(syncResumes)
  })

  it('can be retried to completion', async () => {
    answers['DELETE /api/account'] = () => Response.json({}, { status: 502 })
    await deleteAccount(account, 'keep')
    answers['DELETE /api/account'] = deleted
    expect(await deleteAccount(account, 'keep')).toEqual({ ok: true })
  })

  it('does nothing at all without a token', async () => {
    token = null
    const result = await deleteAccount(account, 'keep')
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/Nothing was deleted/) })
    expect(calls).toEqual([])
    expect(await db.shares.count()).toBe(2)
  })

  it('goes ahead when a link cannot be taken down, and says so', async () => {
    answers['DELETE /api/share/s-mine'] = () => Response.json({}, { status: 500 })
    expect(await deleteAccount(account, 'keep')).toEqual({ ok: true })
    expect((await db.shares.toArray()).map((s) => s.id)).toEqual(['mine'])
    expect(useSyncStore.getState().notice).toMatch(/1 shared link couldn’t/)
  })

  it('waits for a running sync, and nothing starts one afterwards', async () => {
    let release!: () => void
    answers['GET /api/sync/pull'] = () => new Promise((r) => (release = () => r(emptyPull())))
    setSyncContext(account.getToken, USER)
    triggerSync()
    await vi.waitFor(() => expect(release).toBeDefined())
    const result = deleteAccount(account, 'keep')
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).not.toContain('DELETE /api/account')
    release()
    expect(await result).toEqual({ ok: true })
    calls = []
    setSyncContext(account.getToken, USER) // SyncManager remounting
    triggerSync()
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toEqual([])
  })
})

describe('an account deleted elsewhere', () => {
  it('is noticed by sync; unsynced rounds stay, synced ones go', async () => {
    answers['POST /api/sync/push'] = gone
    const handled = new Promise<void>((done) => {
      setSyncContext(account.getToken, USER, () => void handleAccountDeleted(account).then(done))
    })
    triggerSync()
    await handled
    expect((await db.rounds.toArray()).map((r) => [r.id, r.owner]).sort()).toEqual([
      ['draft', 'local'],
      ['edited', 'local'],
      ['mine', 'local'],
    ])
    expect((await db.rounds.get('edited'))?.version).toBeUndefined()
    expect(endSession).toHaveBeenCalledOnce()
    expect(calls).not.toContain('DELETE /api/account')
    expect(useSyncStore.getState().notice).toMatch(/another device.*1 round /)
  })

  it('finishes a deletion begun here with the choice made then', async () => {
    saveDeletionIntent(USER, 'keep')
    await handleAccountDeleted(account)
    expect(calls).toContain('DELETE /api/account')
    expect(await db.rounds.get('synced')).toMatchObject({ owner: 'local' })
  })

  it('treats any other 410 as an ordinary failure', async () => {
    answers['POST /api/sync/push'] = () => new Response('gone', { status: 410 })
    expect(await sync(account.getToken, USER)).toBe('error')
  })
})

it('forgets an old deletion choice once a sync shows the account is alive', async () => {
  saveDeletionIntent(USER, 'erase')
  expect(await sync(account.getToken, USER)).toBe('synced')
  expect(readDeletionIntent(USER)).toBeNull()
})

it('a sync caught by sign-out stores nothing afterwards', async () => {
  let release!: () => void
  answers['GET /api/sync/pull'] = () =>
    new Promise((r) => {
      release = () =>
        r(Response.json({ rounds: [round('late', { dirty: undefined })], maxTs: 5, hasMore: false }))
    })
  const running = sync(account.getToken, USER)
  await vi.waitFor(() => expect(release).toBeDefined())
  await clearAccountRounds()
  release()
  expect(await running).toBe('paused')
  expect((await db.rounds.toArray()).map((r) => r.id).sort()).toEqual(['draft', 'mine'])
})
