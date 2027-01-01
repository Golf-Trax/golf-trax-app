import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signInAs } from '@/test/account'
import { db } from '@/db/db'
import type { Round } from '@/db/types'
import {
  deleteAccount,
  handleAccountDeleted,
  settleReplacedAccount,
  type AccountHandle,
} from './accountDeletion'
import { allowSync, clearSyncContext, setSyncContext, triggerSync } from './controller'
import { readDeletionIntent, saveDeletionIntent } from './deletionIntent'
import { clearAccountRounds, settleSync, sync } from './syncClient'
import { settleOtherAccounts } from './otherAccounts'
import { countRevocations, retryRevocations } from './shareRevocation'
import { checkSignOut, completeSignOut } from './signOut'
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
  endSession = vi.fn(async () => void (token = null))
  account = { userId: USER, getToken: async () => token, endSession }
  useSyncStore.setState({ status: 'synced', notice: null })
  await Promise.all(db.tables.map((t) => t.clear()))
  await signInAs(USER)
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

afterEach(async () => {
  clearSyncContext()
  allowSync(USER)
  await settleSync(0) // or it would answer to the next test
  vi.unstubAllGlobals()
})

describe('deleteAccount', () => {
  it('keeps rounds as an ordinary local library, then takes links down', async () => {
    expect(await deleteAccount(account, 'keep')).toEqual({ ok: true })
    expect(calls).toEqual([
      'DELETE /api/account',
      'DELETE /api/share/s-mine',
      'DELETE /api/share/s-synced',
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
    expect(await readDeletionIntent(USER)).toBeNull()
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
    ['404', () => new Response('', { status: 404 }), /isn’t available/, true],
    ['401', () => Response.json({}, { status: 401 }), /not deleted/, true],
  ])('changes no rounds on %s', async (_name, answer, message, syncResumes) => {
    answers['DELETE /api/account'] = answer
    // No context yet, so a resumed sync can't touch the rounds being compared.
    const before = await snapshot()
    const result = await deleteAccount(account, 'erase')
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(message) })
    expect(await snapshot()).toBe(before)
    expect(endSession).not.toHaveBeenCalled()
    // Links still work, and only an answer we lack leaves the choice waiting.
    expect(calls).toEqual(['DELETE /api/account'])
    expect(await db.shares.count()).toBe(2)
    expect(await readDeletionIntent(USER)).toBe(syncResumes ? null : 'erase')

    calls = []
    setSyncContext(account.getToken, USER)
    triggerSync()
    if (syncResumes) await vi.waitFor(() => expect(calls).not.toEqual([]))
    else await new Promise((r) => setTimeout(r, 20))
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
    expect(useSyncStore.getState().notice).toMatch(/1 link you shared still works/)
    // Not to be handed out again, but not forgotten either.
    expect(await db.shares.count()).toBe(0)
    expect(await countRevocations()).toBe(1)
    delete answers['DELETE /api/share/s-mine']
    calls = []
    await retryRevocations()
    expect(calls).toEqual(['DELETE /api/share/s-mine'])
    expect(await countRevocations()).toBe(0)
  })

  it('erasing does not destroy the only means of taking a link down', async () => {
    answers['DELETE /api/share/s-mine'] = () => Promise.reject(new TypeError('offline'))
    expect(await deleteAccount(account, 'erase')).toEqual({ ok: true })
    expect(await db.rounds.count()).toBe(0)
    expect(await db.linkState.get('revoke:s-mine')).toMatchObject({ value: 'tok-mine' })
  })

  it('leaves the same account able to sync if it is ever used again', async () => {
    await deleteAccount(account, 'keep')
    token = 'new'
    await signInAs(USER)
    calls = []
    setSyncContext(account.getToken, USER)
    triggerSync()
    await vi.waitFor(() => expect(useSyncStore.getState().status).toBe('synced'))
    expect(calls).toContain('GET /api/sync/pull')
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
    await saveDeletionIntent(USER, 'keep')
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
  await saveDeletionIntent(USER, 'erase')
  expect(await sync(account.getToken, USER)).toBe('synced')
  expect(await readDeletionIntent(USER)).toBeNull()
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

describe('when the answer to a deletion never arrived', () => {
  const ids = async () => (await db.rounds.toArray()).map((r) => `${r.id}:${r.owner}`).sort()
  const ALL_LOCAL = ['draft:local', 'edited:local', 'mine:local', 'synced:local']

  beforeEach(() => saveDeletionIntent(USER, 'keep'))

  it('without a token, admits it doesn’t know and can finish here', async () => {
    token = null
    const result = await deleteAccount(account, 'keep')
    if (result.ok) throw new Error('should fail')
    expect(result.message).toMatch(/can’t tell whether/)
    expect(result.message).not.toMatch(/nothing was deleted|not deleted/i)
    expect(await ids()).toContain(`synced:${USER}`)
    expect(await result.finishHere?.()).toEqual({ ok: true })
    expect(await ids()).toEqual(ALL_LOCAL)
    expect(await readDeletionIntent(USER)).toBeNull()
    expect(endSession).toHaveBeenCalledOnce()
    expect(useSyncStore.getState().notice).toMatch(/may still exist/)
    expect(await db.shares.count()).toBe(2) // not known deleted, so links stay
    expect(calls).toEqual([])
  })

  it.each([401, 503])('a %s now doesn’t prove the earlier one failed', async (status) => {
    answers['DELETE /api/account'] = () => Response.json({}, { status })
    const result = await deleteAccount(account, 'erase')
    if (result.ok) throw new Error('should fail')
    expect(result.message).toMatch(/can’t tell whether/)
    expect(result.finishHere).toBeDefined()
    expect(await readDeletionIntent(USER)).toBe('erase') // the latest choice
  })

  it('signing in to the account’s replacement keeps every round', async () => {
    await settleReplacedAccount(USER)
    expect(await ids()).toEqual(ALL_LOCAL)
    expect(await readDeletionIntent(USER)).toBeNull()
  })

  it('so does a browser redirect that comes back as someone else', async () => {
    await settleOtherAccounts('email|2', 'pat@test.com')
    expect(await ids()).toEqual(ALL_LOCAL)
  })

  it('signing out keeps every round, with no warning', async () => {
    token = null
    const logout = vi.fn()
    expect(await checkSignOut(account)).toEqual({ unsaved: 0, refused: 0, inProgress: 0, erases: false })
    await completeSignOut(account, logout)
    expect(await ids()).toEqual(ALL_LOCAL)
    expect(endSession).toHaveBeenCalledOnce()
  })

  it('signing out erases if that was the choice, after saying so', async () => {
    await saveDeletionIntent(USER, 'erase')
    token = null
    expect(await checkSignOut(account)).toEqual({ unsaved: 0, refused: 0, inProgress: 0, erases: true })
    await completeSignOut(account, vi.fn())
    expect(await ids()).toEqual([])
    expect(await countRevocations()).toBe(2)
  })

  it('re-uploads rounds if the same account id comes back empty', async () => {
    const pushed: string[] = []
    answers['POST /api/sync/push'] = () => Response.json({ results: [] })
    const fetchWas = fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/sync/push')) {
        const { rounds } = JSON.parse(String(init?.body)) as { rounds: Round[] }
        pushed.push(...rounds.map((r) => r.id))
        return Response.json({
          results: rounds.map((r) => ({ id: r.id, accepted: true, version: 1 })),
        })
      }
      return fetchWas(url, init)
    })
    expect(await sync(account.getToken, USER)).toBe('synced')
    expect(pushed).toContain('synced')
    expect(await db.rounds.get('synced')).toMatchObject({ owner: USER, version: 1, dirty: 0 })
  })
})

describe('signing out', () => {
  it('saves first, and has nothing to warn about', async () => {
    answers['POST /api/sync/push'] = () =>
      Response.json({
        results: ['edited', 'tombstone'].map((id) => ({ id, accepted: true, version: 4 })),
      })
    expect(await checkSignOut(account)).toEqual({ unsaved: 0, refused: 0, inProgress: 0, erases: false })
  })

  it('warns when it can’t save; going ahead still clears the account’s rounds', async () => {
    token = null
    expect(await checkSignOut(account)).toEqual({ unsaved: 2, refused: 0, inProgress: 0, erases: false })
    expect(await db.rounds.count()).toBe(5)
    const logout = vi.fn()
    await completeSignOut(account, logout)
    expect((await db.rounds.toArray()).map((r) => r.id).sort()).toEqual(['draft', 'mine'])
    expect(logout).toHaveBeenCalledOnce()
  })

  it('does not wait long for a server that never answers', async () => {
    let hangUp = () => {}
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      answers['POST /api/sync/push'] = () => new Promise((_, reject) => (hangUp = reject))
      let check: unknown
      void checkSignOut(account).then((c) => (check = c))
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
        expect(check).toEqual({ unsaved: 2, refused: 0, inProgress: 0, erases: false })
      })
    } finally {
      vi.useRealTimers()
      hangUp()
    }
  })

  it('learns there that the account was deleted elsewhere', async () => {
    answers['POST /api/sync/push'] = gone
    expect(await checkSignOut(account)).toBeNull()
    expect(await db.rounds.get('edited')).toMatchObject({ owner: 'local' })
  })
})

describe('signing in as someone else without signing out', () => {
  it('never uploads the first account’s unsaved rounds, nor loses them', async () => {
    await settleOtherAccounts(USER, 'pat@test.com')
    await settleOtherAccounts('email|2', 'sam@test.com')
    expect(await db.rounds.get('synced')).toBeUndefined()
    expect(await db.rounds.get('edited')).toMatchObject({ owner: USER, dirty: 1 })
    let sent: string[] = []
    const fetchWas = fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.body) sent = (JSON.parse(String(init.body)) as { rounds: Round[] }).rounds.map((r) => r.id)
      return fetchWas(url, init)
    })
    await db.rounds.update('mine', { dirty: 1 })
    await signInAs('email|2')
    await sync(account.getToken, 'email|2')
    expect(sent).toEqual(['mine'])
  })

  it('treats the same email with a new id as the account’s replacement', async () => {
    await settleOtherAccounts(USER, 'pat@test.com')
    await settleOtherAccounts('email|2', 'Pat@test.com')
    expect(await db.rounds.get('edited')).toMatchObject({ owner: 'local' })
  })
})
