/** Mounting the sync wiring, in a tab whose idea of who is signed in may be stale. */
import 'fake-indexeddb/auto'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthContext, INERT } from '@/auth/authContext'
import { db } from '@/db/db'
import type { Round } from '@/db/types'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { roundFromSeed } from '@/domain/watchLink'
import { signInAs } from '@/test/account'
import { clearSyncContext } from './controller'
import { SyncManager } from './SyncManager'
import { useSyncStore, type SyncStatus } from './syncStore'

// There is no DOM here. A server render skips effects, so collect and run them after.
const effects = vi.hoisted(() => [] as (() => void)[])
vi.mock('react', async (original) => {
  const real = await original<typeof import('react')>()
  return { ...real, useEffect: (effect: () => void) => void effects.push(effect) }
})

const A = 'email|a'
const B = 'email|b'
const fetched = vi.fn()
const bRow = { id: 'sync' as const, userId: B, lastPulledTs: 7 }
const round = (over: Partial<Round>): Round => ({
  ...roundFromSeed(VECTOR_SEED, '2026-06-01T12:00:00.000Z'),
  status: 'complete',
  owner: B,
  ...over,
})

/** Mount the page as A, and wait for what it starts to end in `status`. */
async function mountAsA(status: SyncStatus) {
  const auth = {
    ...INERT,
    isConfigured: true,
    isAuthenticated: true,
    userId: A,
    email: 'a@test.com',
    getToken: async () => 'opaque',
  }
  renderToStaticMarkup(
    <AuthContext.Provider value={auth}>
      <SyncManager />
    </AuthContext.Provider>,
  )
  effects.splice(0).forEach((run) => run())
  await vi.waitFor(() => expect(useSyncStore.getState().status).toBe(status), 3000)
}
const stub = (onLine: boolean) => vi.stubGlobal('navigator', { onLine })

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
  await db.rounds.bulkAdd([
    round({ id: 'saved', version: 3, dirty: 0 }),
    round({ id: 'refused', dirty: 0 }),
    round({ id: 'nobody', owner: 'local', dirty: 0 }),
  ])
  await db.syncState.put(bRow)
  useSyncStore.setState({ status: 'syncing', notice: null })
  fetched.mockReset()
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, setInterval() {} })
  vi.stubGlobal('fetch', async (url: string) => {
    fetched(url)
    return Response.json({ results: [], rounds: [], maxTs: 9, hasMore: false })
  })
})
afterEach(() => {
  clearSyncContext()
  vi.unstubAllGlobals()
})

it.each([
  ['online', true],
  ['offline', false],
])('leaves everything alone, and says so, when somebody else has signed in: %s', async (_name, onLine) => {
  stub(onLine)
  await signInAs(B)
  const before = await db.rounds.toArray()
  await mountAsA('paused')
  await new Promise((done) => setTimeout(done, 100)) // for anything still to come
  expect(await db.rounds.toArray()).toEqual(before)
  expect(await db.syncState.toArray()).toEqual([bRow])
  expect(await db.linkState.get('lastAccount')).toBeUndefined()
  expect(useSyncStore.getState().status).toBe('paused')
  expect(fetched).not.toHaveBeenCalled()
})

it('takes the device over when the account it shows is the one signed in', async () => {
  stub(true)
  await signInAs(A)
  await mountAsA('synced')
  expect(await db.rounds.get('saved')).toBeUndefined()
  expect(await db.syncState.get('sync')).toMatchObject({ userId: A })
})
