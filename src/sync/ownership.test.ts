/**
 * Two people, one phone. A round belongs to whoever is signed in when it is made
 * (PHASE2.md §11.5), long before any server hears of it.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiCourse } from '@/api/types'
import { exportBackup, importBackup } from '@/db/backup'
import { cacheCourse, getAllCachedCourses, getCachedCourse } from '@/db/coursesRepo'
import { db } from '@/db/db'
import { createDraftRound, deleteRound, getCompletedRounds, getRound } from '@/db/roundsRepo'
import { buildPhoneMessage, enterHoleScore, finishScoredRound, receiveWatchMessage } from '@/db/scoreRepo'
import type { Round } from '@/db/types'
import { enterScore } from '@/domain/scoreOps'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { decidePush, type SyncRound } from '@/domain/sync'
import { roundFromSeed } from '@/domain/watchLink'
import { deleteAccount, releaseAccountRounds } from './accountDeletion'
import { saveDeletionIntent } from './deletionIntent'
import { settleOtherAccounts } from './otherAccounts'
import { checkSignOut, completeSignOut } from './signOut'
import { clearAccountRounds, prepareMerge, sync } from './syncClient'

const A = 'email|a'
const B = 'email|b'
let online: boolean
let cloud: Map<string, Map<string, SyncRound>>
let loseReply: boolean
let resync: boolean

/** What signing in leaves on disk. Nothing else of it is used: no SDK, no token. */
const signIn = (userId: string) =>
  db.linkState.put({ id: 'account', value: JSON.stringify({ userId, email: `${userId}@x` }), at: 1 })
const syncAs = async (userId: string) => {
  await settleOtherAccounts(userId, `${userId}@x`)
  await prepareMerge()
  return sync(async () => userId, userId)
}
const account = (userId: string) => ({
  userId,
  getToken: async () => (online ? userId : null),
  endSession: async () => {},
})
const signOut = (userId: string) => completeSignOut(account(userId), () => {})
const inCloud = (userId: string) => [...(cloud.get(userId)?.keys() ?? [])]

const course = {
  id: '7',
  club_name: 'Pine',
  course_name: 'Pine',
  tees: {
    male: [
      {
        tee_name: 'Blue',
        number_of_holes: 18,
        holes: Array.from({ length: 18 }, (_, i) => ({ par: 4, yardage: 400, handicap: i + 1 })),
      },
    ],
  },
} as unknown as ApiCourse
const start = () => createDraftRound(course, 'male', 'Blue', '18')
async function play(): Promise<string> {
  const { id } = await start()
  await enterHoleScore(id, 1, { score: 5 })
  await finishScoredRound(id)
  return id
}
const watchSays = (score = 4) =>
  JSON.stringify({
    v: 1,
    kind: 'watch',
    device: 'w-00000002',
    sentAt: 1,
    rounds: [
      {
        seed: VECTOR_SEED,
        ops: enterScore([], VECTOR_SEED.id, 1, { score }, {
          device: 'w-00000002',
          now: 1,
          newId: () => 'f'.repeat(16),
        }),
      },
    ],
  })

beforeEach(async () => {
  online = false
  loseReply = resync = false
  cloud = new Map()
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
    removeItem: (k: string) => void saved.delete(k),
  })
  vi.stubGlobal('navigator', { get onLine() { return online } })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (!online) throw new TypeError('offline')
    if (init?.method === 'DELETE') return Response.json({ deleted: { identity: true } })
    const user = new Headers(init?.headers).get('X-GolfTrax-Authorization')!.slice(7)
    if (!cloud.has(user)) cloud.set(user, new Map())
    const mine = cloud.get(user)!
    if (url.startsWith('/api/sync/push')) {
      const { rounds } = JSON.parse(String(init?.body)) as { rounds: SyncRound[] }
      const results = rounds.map((r) => {
        const d = decidePush(r, mine.get(r.id) ?? null)
        if (d.accepted) mine.set(r.id, { ...r, version: d.version })
        return { id: r.id, accepted: d.accepted, version: d.version }
      })
      if (loseReply) throw new TypeError('lost')
      return Response.json({ results })
    }
    if (resync && !url.includes('since=0')) return Response.json({ resync: true })
    return Response.json({ rounds: [...mine.values()], maxTs: 5, hasMore: false })
  })
  await Promise.all(db.tables.map((t) => t.clear()))
})
afterEach(() => vi.unstubAllGlobals())

describe('the next person', () => {
  it('never gets a round the first one could not upload', async () => {
    await signIn(A)
    const id = await play()
    const made = await db.rounds.get(id)
    expect(made?.owner).toBe(A)
    expect(made?.version).toBeUndefined()
    expect(await checkSignOut(account(A))).toMatchObject({ unsaved: 1, inProgress: 0 })
    await signOut(A)
    online = true
    await signIn(B)
    await syncAs(B)
    expect(inCloud(B)).toEqual([])
    expect(await db.rounds.count()).toBe(0)
  })

  it('never gets a round in progress, and the warning names it', async () => {
    await signIn(A)
    await start()
    online = true // signal does not help a draft
    expect(await checkSignOut(account(A))).toMatchObject({ unsaved: 0, inProgress: 1 })
    await signOut(A)
    expect(await db.rounds.count()).toBe(0)
  })

  it('never uploads one left here because the first did not sign out', async () => {
    await signIn(A)
    const id = await play()
    online = true
    await signIn(B)
    await syncAs(B)
    expect(inCloud(B)).toEqual([])
    expect(await db.rounds.get(id)).toMatchObject({ owner: A })
  })

  it('does not get an anonymous round once it has been sent as someone else’s', async () => {
    await play()
    online = true
    loseReply = true
    await signIn(A)
    expect(await syncAs(A)).toBe('error')
    expect(await checkSignOut(account(A))).toMatchObject({ unsaved: 1 })
    await signOut(A)
    loseReply = false
    await signIn(B)
    await syncAs(B)
    expect(inCloud(B)).toEqual([])
  })
})

it('a round made with nobody signed in is local, and is adopted at the first sign-in', async () => {
  const id = await play()
  expect((await db.rounds.get(id))?.owner).toBe('local')
  online = true
  await signIn(A)
  await syncAs(A)
  expect(inCloud(A)).toEqual([id])
  expect(await db.rounds.get(id)).toMatchObject({ owner: A, version: 1, dirty: 0 })
})

it('signing out tries to send an anonymous round that is waiting for its first upload', async () => {
  const id = await play()
  online = true
  await signIn(A)
  await checkSignOut(account(A))
  expect(inCloud(A)).toEqual([id])
})

describe('a round from a watch', () => {
  it('belongs to whoever is signed in', async () => {
    await signIn(A)
    await receiveWatchMessage(watchSays())
    expect((await db.rounds.get(VECTOR_SEED.id))?.owner).toBe(A)
    expect((await buildPhoneMessage(null)).rounds).toHaveLength(1)
  })

  it('comes back after sign-out only for its owner, even if the cloud never had it', async () => {
    await signIn(A)
    await receiveWatchMessage(watchSays())
    await signOut(A)
    await receiveWatchMessage(watchSays())
    await signIn(B)
    await receiveWatchMessage(watchSays())
    expect(await db.rounds.count()).toBe(0)
    await signIn(A)
    await receiveWatchMessage(watchSays())
    expect((await db.rounds.get(VECTOR_SEED.id))?.holes[0].score).toBe(4)
  })

  it('kept for a newer app, waits for its owner', async () => {
    await signIn(A)
    await receiveWatchMessage(JSON.stringify({ ...JSON.parse(watchSays()), v: 2 }))
    const [row] = await db.linkState.where('id').startsWith('inbox:').toArray()
    await db.linkState.update(row.id, { value: watchSays() })
    const { retryKeptMessages } = await import('@/db/scoreRepo')
    await signOut(A)
    await signIn(B)
    await retryKeptMessages()
    expect(await db.rounds.count()).toBe(0)
    await signIn(A)
    await retryKeptMessages()
    expect((await db.rounds.get(VECTOR_SEED.id))?.owner).toBe(A)
  })
})

describe('a backup', () => {
  const file = (over: Partial<Round>): Round => ({
    ...roundFromSeed(VECTOR_SEED, '2026-06-01T12:00:00.000Z'),
    status: 'complete',
    dirty: 0,
    ...over,
  })
  const restore = (rounds: Round[]) => importBackup({ courses: [], rounds, profile: null })

  it('restored while signed in belongs to that account and is uploaded', async () => {
    await signIn(A)
    await restore([file({ owner: B, version: 9, serverUpdatedAt: 'x' })])
    const r = await db.rounds.get(VECTOR_SEED.id)
    expect(r).toMatchObject({ owner: A, dirty: 1 })
    expect(r?.version).toBeUndefined()
    online = true
    await syncAs(A)
    expect(inCloud(A)).toEqual([VECTOR_SEED.id])
  })

  it('keeps what the same account’s server already has', async () => {
    await signIn(A)
    await restore([file({ owner: A, version: 3 })])
    expect(await db.rounds.get(VECTOR_SEED.id)).toMatchObject({ owner: A, version: 3, dirty: 1 })
  })

  it('is unchanged for someone with no account', async () => {
    await restore([file({ owner: 'local' })])
    // The two marks are local to sync: a restored round may already be in some cloud.
    expect(await db.rounds.get(VECTOR_SEED.id)).toEqual(
      file({ owner: 'local', dirty: 1, restored: 1 }),
    )
  })

  it('of an account, restored signed out, is this device’s own; its deletes are ignored', async () => {
    await restore([
      file({ owner: A, version: 3 }),
      file({ id: 'dead', owner: A, version: 2, deletedAt: '2026-06-02T00:00:00.000Z' }),
    ])
    expect((await db.rounds.toArray()).map((r) => [r.id, r.owner, r.version])).toEqual([
      [VECTOR_SEED.id, 'local', undefined],
    ])
  })

  it('neither holds nor overwrites rounds waiting for another account', async () => {
    await signIn(A)
    const id = await play()
    await signIn(B)
    expect((await exportBackup()).data.rounds).toEqual([])
    await restore([file({ id })])
    expect((await db.rounds.get(id))?.owner).toBe(A)
  })
})

describe('owned is not the same as saved', () => {
  it('deleting a draft leaves nothing behind; deleting a finished round tells the server', async () => {
    await signIn(A)
    const draft = await start()
    const done = await play()
    await deleteRound(draft.id)
    await deleteRound(done)
    expect(await db.rounds.toCollection().primaryKeys()).toEqual([done])
    // Nothing of value is lost with it, so nothing to warn about.
    expect(await checkSignOut(account(A))).toMatchObject({ unsaved: 0, inProgress: 0 })
  })

  it('a resync, a release and a change of person keep rounds the server never had', async () => {
    await signIn(A)
    const id = await play()
    // Refused by the server as malformed: no longer queued, still the only copy.
    await db.rounds.update(id, { dirty: 0 })
    await db.syncState.put({ id: 'sync', userId: A, lastPulledTs: 3 })
    online = resync = true
    await syncAs(A)
    expect(await db.rounds.get(id)).toBeDefined()
    expect(await checkSignOut(account(A))).toMatchObject({ unsaved: 0, refused: 1 })
    await settleOtherAccounts(B, 'b@x')
    expect(await db.rounds.get(id)).toBeDefined()
    await releaseAccountRounds(A)
    expect((await db.rounds.get(id))?.owner).toBe('local')
  })

  it.each(['keep', 'erase'] as const)('deleting the account can %s them', async (choice) => {
    await signIn(A)
    await play()
    await start()
    online = true
    expect(await deleteAccount(account(A), choice)).toEqual({ ok: true })
    const left = await db.rounds.toArray()
    expect(left.map((r) => r.owner)).toEqual(choice === 'keep' ? ['local', 'local'] : [])
    expect(await db.linkState.get('account')).toBeUndefined()
  })
})

it('signing out removes the account and its rounds together', async () => {
  await signIn(A)
  await play()
  await clearAccountRounds()
  expect(await db.linkState.get('account')).toBeUndefined()
  expect((await db.rounds.get((await play())))?.owner).toBe('local')
})

describe('a round waiting for the last person', () => {
  const waiting = async () => {
    await signIn(A)
    await settleOtherAccounts(A, 'pat@x')
    const id = await play()
    await db.shares.add({ id, shareId: `s-${id}`, revokeToken: 't', url: '', imageUrl: '', createdAt: '' })
    await signIn(B)
    await settleOtherAccounts(B, 'sam@x')
    return id
  }

  it('is no part of the next one’s sign-out: not counted, not cleared', async () => {
    const id = await waiting()
    expect(await checkSignOut(account(B))).toMatchObject({ unsaved: 0, inProgress: 0, refused: 0 })
    const own = await play()
    expect(await checkSignOut(account(B))).toMatchObject({ unsaved: 1 })
    await signOut(B)
    expect(await db.rounds.toCollection().primaryKeys()).toEqual([id])
    expect(await getCompletedRounds()).toEqual([])
    await signIn(A)
    expect((await getCompletedRounds()).map((r) => r.id)).toEqual([id])
    expect(own).not.toBe(id)
  })

  it.each(['keep', 'erase'] as const)('outlives the next one’s account, links and all (%s)', async (choice) => {
    const id = await waiting()
    await play()
    online = true
    expect(await deleteAccount(account(B), choice)).toEqual({ ok: true })
    expect(await db.rounds.get(id)).toMatchObject({ owner: A, dirty: 1 })
    expect(await db.shares.get(id)).toBeDefined()
    expect(await db.rounds.count()).toBe(choice === 'keep' ? 2 : 1)
  })

  it('is given to its owner’s new account if the old one was deleted meanwhile', async () => {
    const id = await waiting()
    await signOut(B)
    await signIn('email|a2')
    await settleOtherAccounts('email|a2', 'Pat@x')
    expect((await db.rounds.get(id))?.owner).toBe('local')
  })

  it('is not touched by a sign-out in a tab that still shows its owner', async () => {
    const id = await waiting()
    await signOut(A)
    expect(await db.rounds.get(id)).toMatchObject({ owner: A })
    expect(await db.linkState.get('account')).toBeDefined()
  })
})

it('a round started in a tab still showing someone else is the signed-in person’s', async () => {
  await signIn(A)
  await signIn(B) // in another tab; nothing in this one has noticed
  const { id, owner } = await start()
  expect(owner).toBe(B)
  expect((await getRound(id))?.id).toBe(id)
  await signIn(A)
  expect(await getRound(id)).toBeUndefined()
})

describe('courses of somebody whose rounds were cleared for the next person', () => {
  const MANUAL = 'manual-1'
  const names = { club_name: 'Home', course_name: 'Home' }
  const played = '2026-06-01T12:00:00.000Z'
  const theirs = (id: string, over: Partial<Round> = {}): Round => ({
    ...roundFromSeed({ ...VECTOR_SEED, id, clubName: 'Home', courseName: 'Home' }, played),
    date: played,
    status: 'complete',
    owner: A,
    version: 1,
    dirty: 0,
    ...over,
  })
  const list = async () =>
    Object.fromEntries((await getAllCachedCourses()).map((c) => [c.id, c.lastPlayedDate]))
  const handOver = async (to: string) => {
    await signIn(to)
    await settleOtherAccounts(to, `${to}@x`)
  }

  beforeEach(async () => {
    await db.courses.bulkAdd([
      { id: 'api', cachedAt: played, lastPlayedDate: played, ...names },
      { id: MANUAL, cachedAt: played, lastPlayedDate: played, isManual: true, ...names },
    ] as never)
    await signIn(A)
    await settleOtherAccounts(A, `${A}@x`)
  })

  it.each([
    ['saved', {}],
    ['deleted, not yet synced', { dirty: 1, deletedAt: '2026-06-02T00:00:00.000Z' }],
  ] as const)('are not shown as played; they are there for their owner (%s)', async (_n, over) => {
    await db.rounds.bulkAdd([
      theirs('1', { courseId: 'api', ...over }),
      theirs('2', { courseId: MANUAL, ...over }),
    ])
    await handOver(B)
    expect(await list()).toEqual({ api: undefined })
    expect(await getCachedCourse(MANUAL)).toBeUndefined()
    const file = await exportBackup()
    expect(JSON.stringify(file.data)).not.toMatch(/email\|a|manual-1|heldFor/)
    await cacheCourse({ id: 'api', ...names } as never)
    await settleOtherAccounts(B, `${B}@x`) // runs whenever the screen changes
    await signOut(B)
    expect(await list()).toEqual({ api: undefined })
    await handOver(A) // offline: none of the rounds are back yet
    expect(await list()).toEqual({ api: played, [MANUAL]: played })
    await handOver(B)
    expect(await list()).toEqual({ api: undefined })
  })

  it('keep the next person’s own date, and are listed if they too have played there', async () => {
    const mine = '2026-05-01T12:00:00.000Z'
    await db.rounds.bulkAdd([
      theirs('1', { courseId: 'api' }),
      theirs('2', { courseId: MANUAL }),
      theirs('3', { courseId: 'api', owner: 'local', date: mine }),
      theirs('4', { courseId: MANUAL, owner: 'local', date: mine }),
    ])
    await handOver(B)
    expect(await list()).toEqual({ api: mine, [MANUAL]: mine })
  })

  it('stay unlisted when the next person has a different course under the same id', async () => {
    await db.rounds.add(theirs('1', { courseId: MANUAL }))
    await handOver(B)
    await db.rounds.add(theirs('2', { courseId: MANUAL, owner: B, clubName: 'Away', courseName: 'Away' }))
    expect(await list()).not.toHaveProperty(MANUAL)
  })

  it('go to the account’s replacement, and are as before after an ordinary sign-out', async () => {
    await db.rounds.add(theirs('1', { courseId: MANUAL }))
    await handOver(B)
    await signOut(B)
    await signIn('email|a2')
    await settleOtherAccounts('email|a2', `${A}@x`)
    expect(await list()).toHaveProperty(MANUAL)
    await handOver(A)
    await db.rounds.add(theirs('2', { courseId: MANUAL }))
    await signOut(A)
    expect(await list()).toHaveProperty(MANUAL)
  })

  it('do not show if their owner had asked to delete the account and erase', async () => {
    await db.rounds.add(theirs('1', { courseId: MANUAL }))
    await saveDeletionIntent(A, 'erase')
    await handOver(B)
    expect(await list()).not.toHaveProperty(MANUAL)
  })
})

it('a pull for one account never replaces another’s unsaved round of the same id', async () => {
  await signIn(A)
  await settleOtherAccounts(A, 'a@x')
  const id = await play()
  const local = await db.rounds.get(id)
  cloud.set(B, new Map([[id, { ...local!, version: 7, notes: 'theirs' } as SyncRound]]))
  online = true
  await signIn(B)
  await syncAs(B)
  expect(await db.rounds.get(id)).toEqual(local)
  expect(await getRound(id)).toBeUndefined()
  // A returns, and their copy is saved. Then B does.
  await signIn(A)
  await syncAs(A)
  expect(inCloud(A)).toEqual([id])
  await signIn(B)
  await syncAs(B)
  expect(await getRound(id)).toMatchObject({ owner: B, version: 7, notes: 'theirs' })
})
