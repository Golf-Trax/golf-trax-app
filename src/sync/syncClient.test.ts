// fake-indexeddb must be installed before the Dexie singleton is imported.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import type { Round } from '@/db/types'
import { decidePush, isCursorStale, versionOf } from '@/domain/sync'
import { sync, prepareMerge, clearAccountRounds, reapTombstones } from './syncClient'
import { updateHolesInRound } from '@/db/roundsRepo'
import { setSyncUser } from './syncState'
import { clearForSignOut, clearSyncContext } from './controller'
import { useSyncStore } from './syncStore'
import { importBackup } from '@/db/backup'
import { parseBackup } from '@/domain/backup'
import { useActiveRound } from '@/store/activeRound'
import { deleteRound, finalizeRound, updateRoundNotes } from '@/db/roundsRepo'

/**
 * Integration tests for the sync engine glue (Dexie + fetch), which the pure
 * module and API parity tests don't exercise. A fake IndexedDB backs the store
 * and an in-memory server mirrors the real endpoints (reusing the same pure
 * decisions), so a full push→pull round-trip can be driven and asserted.
 */

const USER = 'auth0|matt'
const getToken = async () => 'test-token'
// A fixed "now". Seeded serverTs must be realistic epoch ms near this — a tiny
// value (e.g. 1000) looks >90 days old to the cursor and spuriously resyncs.
const NOW_MS = Date.parse('2026-07-28T00:00:00.000Z')

// --- in-memory server (mirrors api/src/functions/sync.js) ----------------

interface StoredDoc extends Record<string, unknown> {
  id: string
  version: number
  serverUpdatedAt?: string
  deletedAt?: string
  /** Server-owned pagination key (epoch ms) — mirrors the real `serverTs`. */
  serverTs: number
}

class FakeServer {
  docs = new Map<string, StoredDoc>()
  // Recent epoch ms so cursors are never spuriously "stale" (§11.3).
  clock = NOW_MS - 1_000_000
  nowMs = NOW_MS

  /** Seed a doc as if written by another device. */
  seed(doc: Partial<StoredDoc> & { id: string }): void {
    this.clock += 1
    this.docs.set(doc.id, { version: 1, serverTs: this.clock, ...doc } as StoredDoc)
  }

  push(body: { rounds: Array<Record<string, unknown>> }) {
    const results = []
    for (const raw of body.rounds) {
      const id = raw.id as string
      const base = Number.isFinite(raw.version) ? (raw.version as number) : 0
      const stored = this.docs.get(id) ?? null
      const decision = decidePush({ version: base, deletedAt: raw.deletedAt as string }, stored)
      if (!decision.accepted) {
        results.push({ id, accepted: false, version: decision.version, serverUpdatedAt: stored?.serverUpdatedAt })
        continue
      }
      if (stored && decision.version === versionOf(stored)) {
        results.push({ id, accepted: true, version: stored.version, serverUpdatedAt: stored.serverUpdatedAt })
        continue
      }
      this.clock += 1
      const serverUpdatedAt = new Date(this.clock).toISOString()
      const doc = { ...raw, id, version: decision.version, serverUpdatedAt, serverTs: this.clock } as StoredDoc
      this.docs.set(id, doc)
      results.push({ id, accepted: true, version: decision.version, serverUpdatedAt })
    }
    return { results }
  }

  pull(since: number, sinceId: string, limit: number, syncedAt = 0) {
    if (isCursorStale(syncedAt, this.nowMs)) {
      return { resync: true, rounds: [], maxTs: 0, maxId: '', hasMore: false }
    }
    // Keyset over the same total `(serverTs, id)` order the real Cosmos query
    // uses, with ordinal id comparison — the SAME comparison the `id > sinceId`
    // keyset filter uses — mirroring Cosmos, where ORDER BY and the range
    // predicate share one collation. (Sorting with localeCompare but filtering
    // with `>` would desync the two and break keyset paging.)
    const idCmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
    const all = [...this.docs.values()]
      .filter((d) => d.serverTs > since || (d.serverTs === since && d.id > sinceId))
      .sort((a, b) => a.serverTs - b.serverTs || idCmp(a.id, b.id))
    const page = all.slice(0, limit)
    const rounds = page.map((d) => {
      // Strip the server-internal serverTs, like the real toClientRound.
      const copy: Record<string, unknown> = { ...d }
      delete copy.serverTs
      return copy
    })
    const last = page[page.length - 1]
    return {
      rounds,
      maxTs: last ? last.serverTs : since,
      maxId: last ? last.id : sinceId,
      hasMore: page.length === limit,
    }
  }
}

let server: FakeServer

function installFetch(srv: FakeServer) {
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    let payload: unknown
    if (url.pathname === '/api/sync/push') {
      payload = srv.push(JSON.parse(String(init?.body)))
    } else if (url.pathname === '/api/sync/pull') {
      payload = srv.pull(
        Number(url.searchParams.get('since') ?? 0),
        url.searchParams.get('sinceId') ?? '',
        Number(url.searchParams.get('limit') ?? 100),
        Number(url.searchParams.get('syncedAt') ?? 0),
      )
    } else {
      throw new Error(`unexpected fetch: ${url.pathname}`)
    }
    return { ok: true, status: 200, json: async () => payload } as unknown as Response
  }) as unknown as typeof fetch
}

function round(overrides: Partial<Round> = {}): Round {
  return {
    id: 'r1',
    courseId: '1',
    courseName: 'Pine Ridge',
    clubName: 'Pine Ridge GC',
    gender: 'male',
    teeName: 'Blue',
    roundLength: '18',
    status: 'complete',
    date: '2026-07-01T12:00:00.000Z',
    holes: [{ holeNumber: 1, par: 4, handicap: 5, yardage: 400, score: 5 }],
    updatedAt: '2026-07-01T14:00:00.000Z',
    dirty: 1,
    owner: 'local',
    ...overrides,
  }
}

beforeEach(async () => {
  // Pin the client's clock to the fake server's NOW_MS. sync() reaps tombstones
  // against the real Date.now(), so without this every hard-coded fixture date
  // silently ages out: the "2026-07-10" delete below crossed the 90-day TTL on
  // 2026-10-08 and started being reaped mid-test. Only Date is faked —
  // fake-indexeddb schedules work on real timers.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW_MS)
  await db.rounds.clear()
  await db.syncState.clear()
  server = new FakeServer()
  installFetch(server)
  // Reset the in-memory status store so status assertions read absolute values.
  useSyncStore.setState({ status: 'signed-out', lastSyncedAt: null })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('push', () => {
  it('adopts local rounds into the account and clears dirty on ack', async () => {
    await db.rounds.add(round({ id: 'r1' }))
    await sync(getToken, USER)

    const local = await db.rounds.get('r1')
    expect(local?.owner).toBe(USER)
    expect(local?.dirty).toBe(0)
    expect(local?.version).toBe(1)
    expect(server.docs.get('r1')?.version).toBe(1)
  })

  it('does not push drafts (§11.11)', async () => {
    await db.rounds.add(round({ id: 'd1', status: 'draft' }))
    await sync(getToken, USER)
    expect(server.docs.has('d1')).toBe(false)
    // draft stays dirty locally, untouched by sync
    expect((await db.rounds.get('d1'))?.dirty).toBe(1)
  })

  it('propagates a delete as a server tombstone', async () => {
    // A previously-synced round, now soft-deleted locally.
    server.seed({ id: 'r1', version: 1 })
    await db.rounds.add(
      round({ id: 'r1', owner: USER, version: 1, dirty: 1, deletedAt: '2026-07-10T00:00:00.000Z' }),
    )
    await sync(getToken, USER)
    const stored = server.docs.get('r1')
    expect(stored?.deletedAt).toBe('2026-07-10T00:00:00.000Z')
    expect(stored?.version).toBe(2)
    expect((await db.rounds.get('r1'))?.dirty).toBe(0)
  })
})

describe('pull', () => {
  it('applies a round created on another device, adopting ownership', async () => {
    server.seed({ ...round({ id: 'remote-1', notes: 'from device B' }), version: 3 })
    await sync(getToken, USER)
    const local = await db.rounds.get('remote-1')
    expect(local?.notes).toBe('from device B')
    expect(local?.owner).toBe(USER)
    expect(local?.dirty).toBe(0)
  })

  it('drains every record via keyset paging when a full page shares one serverTs', async () => {
    // 150 rounds all stamped the same serverTs — the case that stalls a
    // maxTs-only cursor and that OFFSET paging can skip. Keyset paging over the
    // total (serverTs, id) order must drain all of them exactly once (§11.9 fix).
    // A realistic recent epoch-ms value; a tiny one would look >90 days stale to
    // the cursor and spuriously resync.
    const ts = server.nowMs
    for (let i = 0; i < 150; i += 1) {
      server.docs.set(`s${i}`, { ...round({ id: `s${i}` }), version: 1, serverTs: ts } as StoredDoc)
    }
    await sync(getToken, USER)
    const count = await db.rounds.filter((r) => r.id.startsWith('s')).count()
    expect(count).toBe(150)
    // Two pull pages (100 + 50) via keyset advance, no infinite loop.
    const pulls = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => String(c[0]).includes('/api/sync/pull'),
    )
    expect(pulls.length).toBe(2)
    expect((await db.syncState.get('sync'))?.lastPulledTs).toBe(ts)
  })

  it('re-applying an unchanged pull is idempotent', async () => {
    server.seed({ ...round({ id: 'r1' }), version: 2 })
    await sync(getToken, USER)
    const first = await db.rounds.get('r1')
    await sync(getToken, USER) // pull again from the advanced cursor
    const second = await db.rounds.get('r1')
    expect(second).toEqual(first)
  })
})

describe('stale-cursor resync (§11.3)', () => {
  it('drops account rounds the server no longer has and re-pulls fresh', async () => {
    // Cursor 91 days old (epoch ms) → server signals full resync.
    const stale = server.nowMs - 91 * 86_400_000
    await setSyncUser(USER)
    await db.syncState.put({ id: 'sync', userId: USER, lastPulledTs: stale })
    // A local account round the server no longer has (should be cleared).
    await db.rounds.add(round({ id: 'gone', owner: USER, version: 1, dirty: 0 }))
    // A local-only round that must be preserved across the resync.
    await db.rounds.add(round({ id: 'mine', owner: 'local', dirty: 1 }))
    // What the account actually has now.
    server.seed({ ...round({ id: 'fresh' }), version: 1 })

    await sync(getToken, USER)

    expect(await db.rounds.get('gone')).toBeUndefined()
    expect(await db.rounds.get('fresh')).toBeDefined()
    expect(await db.rounds.get('mine')).toBeDefined()
  })
})

describe('logout data rule (§11.5)', () => {
  it('clears account-owned rounds but keeps local-only ones', async () => {
    await db.rounds.bulkAdd([
      round({ id: 'acct', owner: USER, version: 1, dirty: 0 }),
      round({ id: 'local', owner: 'local', dirty: 1 }),
    ])
    await db.syncState.put({ id: 'sync', userId: USER, lastPulledTs: 42 })

    await clearAccountRounds()

    expect(await db.rounds.get('acct')).toBeUndefined()
    expect(await db.rounds.get('local')).toBeDefined()
    const state = await db.syncState.get('sync')
    expect(state?.userId).toBeNull()
    expect(state?.lastPulledTs).toBe(0)
  })
})

describe('reapTombstones (§11.3)', () => {
  it('drops synced tombstones past the TTL, keeping recent and dirty ones', async () => {
    const now = Date.parse('2026-07-28T00:00:00.000Z')
    const old = new Date(now - 91 * 86_400_000).toISOString()
    const recent = new Date(now - 10 * 86_400_000).toISOString()
    await db.rounds.bulkAdd([
      round({ id: 'old-synced', owner: USER, version: 1, dirty: 0, deletedAt: old }),
      round({ id: 'old-dirty', owner: USER, version: 1, dirty: 1, deletedAt: old }),
      round({ id: 'recent-synced', owner: USER, version: 1, dirty: 0, deletedAt: recent }),
      round({ id: 'alive', owner: USER, version: 1, dirty: 0 }),
    ])
    await reapTombstones(now)
    expect(await db.rounds.get('old-synced')).toBeUndefined() // reaped
    expect(await db.rounds.get('old-dirty')).toBeDefined() // unpushed delete kept
    expect(await db.rounds.get('recent-synced')).toBeDefined() // within TTL kept
    expect(await db.rounds.get('alive')).toBeDefined() // not a tombstone
  })
})

describe('prepareMerge (§6.4)', () => {
  it('marks local completed rounds dirty for adoption, leaving drafts', async () => {
    await db.rounds.bulkAdd([
      round({ id: 'c', status: 'complete', owner: 'local', dirty: 0 }),
      round({ id: 'd', status: 'draft', owner: 'local', dirty: 0 }),
    ])
    await prepareMerge()
    expect((await db.rounds.get('c'))?.dirty).toBe(1)
    expect((await db.rounds.get('d'))?.dirty).toBe(0)
  })
})

describe('status paths', () => {
  it('reports "paused" and makes no network call when no token is available', async () => {
    // A dirty, pushable round that must NOT be sent while paused.
    await db.rounds.add(round({ id: 'r1' }))
    const status = await sync(async () => null, USER)
    expect(status).toBe('paused')
    expect(useSyncStore.getState().status).toBe('paused')
    // The whole point of "paused": nothing leaves the device (§4).
    expect((global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0)
    // The round stays dirty (unpushed) so it syncs once a token is available again.
    expect((await db.rounds.get('r1'))?.dirty).toBe(1)
  })

  it('treats a throwing token provider as paused, not an error (never rejects)', async () => {
    await db.rounds.add(round({ id: 'r1' }))
    // A future auth adapter that throws (e.g. a dead refresh token) is the same
    // "no valid token" case as a null return — it must resolve to `paused`, not
    // the backoff-worthy `error`, so we never hot-loop an unrefreshable token
    // (§9). sync() must never reject, and no token means nothing is sent.
    const status = await sync(async () => {
      throw new Error('auth down')
    }, USER)
    expect(status).toBe('paused')
    expect(useSyncStore.getState().status).toBe('paused')
    expect((global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0)
    expect((await db.rounds.get('r1'))?.dirty).toBe(1)
  })

  it('reports "error" when the backend rejects a push, leaving the round dirty', async () => {
    await db.rounds.add(round({ id: 'r1' }))
    // Push fails hard; the engine swallows it into a status and never throws.
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/sync/push') {
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response
      }
      return { ok: true, status: 200, json: async () => server.pull(0, '', 100) } as unknown as Response
    }) as unknown as typeof fetch

    const status = await sync(getToken, USER)
    expect(status).toBe('error')
    expect(useSyncStore.getState().status).toBe('error')
    // Left dirty so a backoff retry can re-push it.
    expect((await db.rounds.get('r1'))?.dirty).toBe(1)
  })

  it('reports "synced" and stamps lastSyncedAt on a clean round-trip', async () => {
    server.seed({ ...round({ id: 'r1' }), version: 1 })
    const status = await sync(getToken, USER)
    expect(status).toBe('synced')
    const store = useSyncStore.getState()
    expect(store.status).toBe('synced')
    expect(typeof store.lastSyncedAt).toBe('number')
  })
})

describe('auth header', () => {
  it('sends the bearer via X-GolfTrax-Authorization on every /api/sync call', async () => {
    // SWA overwrites the standard Authorization header on managed-function
    // requests, so the bearer must ride in the custom header on both push and
    // pull. Dropping it breaks all authenticated sync in production while every
    // local/proxy-mode run stays green — exactly the kind of glue this suite guards.
    await db.rounds.add(round({ id: 'r1' })) // forces a push
    server.seed({ ...round({ id: 'r2' }), version: 1 }) // ensures a pull returns data
    await sync(getToken, USER)

    const calls = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) =>
      String(c[0]).includes('/api/sync/'),
    )
    expect(calls.length).toBeGreaterThanOrEqual(2) // at least one push + one pull
    for (const [, init] of calls) {
      const headers = (init?.headers ?? {}) as Record<string, string>
      expect(headers['X-GolfTrax-Authorization']).toBe('Bearer test-token')
    }
  })
})

describe('shared-device lifecycle — client logout isolation (§11.5)', () => {
  // Scope note: this guards the *client-side* half of shared-device safety — that
  // `clearAccountRounds` wipes A's rows on sign-out so they never persist into
  // B's session. It does NOT prove server-side cross-account scoping: the client
  // has no per-user pull filter to regress (it stamps `owner = accountId` on
  // whatever it receives), so the real cross-partition defense is the backend's
  // JWT-scoped query, which belongs to api/ coverage — not this test.
  it('adopts A, syncs, then keeps none of A on B after sign-out/sign-in', async () => {
    const A = 'auth0|alice'
    const B = 'auth0|bob'

    // 1. Anonymous use: one completed local round + one in-progress draft.
    await db.rounds.bulkAdd([
      round({ id: 'a-round', owner: 'local', dirty: 0 }),
      round({ id: 'a-draft', status: 'draft', owner: 'local', dirty: 0 }),
    ])

    // 2. Sign in as A: merge adopts local completed rounds; first sync pushes them.
    await setSyncUser(A)
    await prepareMerge()
    await sync(getToken, A)
    const adopted = await db.rounds.get('a-round')
    expect(adopted?.owner).toBe(A)
    expect(adopted?.dirty).toBe(0)
    expect(server.docs.has('a-round')).toBe(true)
    // Drafts never sync and never leave the device (§11.11).
    expect(server.docs.has('a-draft')).toBe(false)

    // 3. Another of A's devices writes a round; A pulls it here.
    server.seed({ ...round({ id: 'a-fromB', notes: 'phone' }), version: 1 })
    await sync(getToken, A)
    expect((await db.rounds.get('a-fromB'))?.owner).toBe(A)

    // 4. Sign out on this shared device: A's account rounds are wiped, the
    //    local-only draft is kept, and the cursor resets.
    await clearAccountRounds()
    expect(await db.rounds.get('a-round')).toBeUndefined()
    expect(await db.rounds.get('a-fromB')).toBeUndefined()
    expect(await db.rounds.get('a-draft')).toBeDefined()
    const cleared = await db.syncState.get('sync')
    expect(cleared?.userId).toBeNull()
    expect(cleared?.lastPulledTs).toBe(0)

    // 5. Sign in as B. A fresh server stands in for B's own JWT-scoped partition
    //    (the real server would never return A's docs to B's token). The point of
    //    this step is the client side: after the step-4 wipe, signing in as B must
    //    surface B's rounds and hold none of A's — i.e. `clearAccountRounds` really
    //    cleared them, not merely masked them behind the cursor reset.
    server = new FakeServer()
    installFetch(server)
    server.seed({ ...round({ id: 'b-round', notes: 'bob only' }), version: 1 })
    await setSyncUser(B)
    await sync(getToken, B)

    expect((await db.rounds.get('b-round'))?.owner).toBe(B)
    expect(await db.rounds.get('a-round')).toBeUndefined()
    expect(await db.rounds.get('a-fromB')).toBeUndefined()
    // The anonymous draft still belongs to the device, untouched by either account.
    expect((await db.rounds.get('a-draft'))?.owner).toBe('local')
  })
})

describe('invalid-ack quarantine', () => {
  it('clears dirty but keeps the round, and never re-pushes it', async () => {
    await db.rounds.add(round({ id: 'bad', owner: USER, version: 1 }))
    // Server rejects the push as structurally invalid.
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/sync/push') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ results: [{ id: 'bad', invalid: true }] }),
        } as unknown as Response
      }
      return { ok: true, status: 200, json: async () => server.pull(0, '', 100) } as unknown as Response
    }) as unknown as typeof fetch

    await sync(getToken, USER)
    const quarantined = await db.rounds.get('bad')
    expect(quarantined).toBeDefined() // still visible / exportable
    expect(quarantined?.dirty).toBe(0) // won't re-push every cycle

    // A second run against the real server confirms it is not resent.
    installFetch(server)
    await sync(getToken, USER)
    expect(server.docs.has('bad')).toBe(false)
  })
})

describe('a rejected round is never lost', () => {
  /** An account round edited into something the server refuses. */
  async function quarantine(midFlight?: () => Promise<unknown>) {
    server.seed({ ...round({ id: 'bad' }), version: 1 })
    await db.rounds.add(round({ id: 'bad', owner: USER, version: 1, notes: 'only copy' }))
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      let payload: unknown = server.pull(0, '', 100)
      if (url.pathname === '/api/sync/push') {
        await midFlight?.()
        payload = { results: [{ id: 'bad', accepted: false, invalid: true }] }
      }
      return { ok: true, status: 200, json: async () => payload } as unknown as Response
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    installFetch(server)
  }

  it('is marked so the golfer can see it, until the server accepts it', async () => {
    await quarantine()
    expect((await db.rounds.get('bad'))?.refused).toBe(1)
    await updateHolesInRound('bad', [{ index: 0, patch: { score: 4 } }])
    await sync(getToken, USER)
    expect(server.docs.has('bad')).toBe(true)
    expect((await db.rounds.get('bad'))?.refused).toBeUndefined()
    expect(server.docs.get('bad')).not.toHaveProperty('refused')
  })

  it('survives sign-out', async () => {
    await quarantine()
    await clearAccountRounds()
    expect((await db.rounds.get('bad'))?.notes).toBe('only copy')
  })

  it('survives a stale-cursor resync', async () => {
    await quarantine()
    await db.syncState.put({ id: 'sync', userId: USER, lastPulledTs: NOW_MS - 91 * 86_400_000 })
    await sync(getToken, USER)
    expect((await db.rounds.get('bad'))?.notes).toBe('only copy')
  })

  it('stays queued if it was corrected while the push was in flight', async () => {
    await quarantine(() => db.rounds.update('bad', { updatedAt: '2026-07-02T00:00:00.000Z' }))
    expect((await db.rounds.get('bad'))?.dirty).toBe(1)
  })
})

describe('single-flight coalescing', () => {
  it('coalesces concurrent triggers into one push/pull round-trip', async () => {
    await db.rounds.add(round({ id: 'r1' })) // one pushable round
    const p1 = sync(getToken, USER)
    const p2 = sync(getToken, USER)
    expect(p1).toBe(p2) // same in-flight promise, not a second run
    await Promise.all([p1, p2])

    const calls = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    const pushes = calls.filter((c) => String(c[0]).includes('/api/sync/push'))
    const pulls = calls.filter((c) => String(c[0]).includes('/api/sync/pull'))
    expect(pushes.length).toBe(1)
    expect(pulls.length).toBe(1)
  })
})

describe('compare-and-clear under a mid-flight edit (§11.4)', () => {
  it('keeps dirty set when the round changes between push and ack', async () => {
    await db.rounds.add(round({ id: 'r1', owner: USER, version: 1 }))
    // Simulate the user editing the round while its push is in flight: mutate the
    // local row during the push request, before the ack is reconciled.
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/sync/push') {
        const payload = server.push(JSON.parse(String(init?.body)))
        await db.rounds.update('r1', { updatedAt: '2026-07-02T00:00:00.000Z' })
        return { ok: true, status: 200, json: async () => payload } as unknown as Response
      }
      return { ok: true, status: 200, json: async () => server.pull(0, '', 100) } as unknown as Response
    }) as unknown as typeof fetch

    await sync(getToken, USER)
    const r = await db.rounds.get('r1')
    // Ownership is adopted from the ack, but dirty stays 1 so the newer edit is
    // pushed on the next cycle — the compare-and-clear guard (§11.4).
    expect(r?.owner).toBe(USER)
    expect(r?.dirty).toBe(1)
  })
})

describe('restoring a backup, then syncing', () => {
  const backupOf = (r: Round) => ({ courses: [], rounds: [r], profile: null })
  const live = async () => (await db.rounds.toArray()).filter((r) => !r.deletedAt)
  const synced = () => round({ version: 1, owner: USER, dirty: 0, notes: 'keep me' })
  const serverDeleted = () =>
    server.seed({ ...round(), version: 2, deletedAt: '2026-07-10T00:00:00.000Z' })

  it('keeps a round whose delete already synced, under a new id', async () => {
    await db.rounds.add(synced())
    server.seed({ ...synced(), id: 'r1' })
    await db.rounds.update('r1', { deletedAt: '2026-07-10T00:00:00.000Z', dirty: 1 })
    await sync(getToken, USER)
    await importBackup(backupOf(synced()))
    await sync(getToken, USER)
    expect((await live()).map((r) => [r.id, r.notes])).toEqual([['r1~1', 'keep me']])
    expect(server.docs.get('r1~1')?.deletedAt).toBeUndefined()
    expect(server.docs.get('r1')?.deletedAt).toBeDefined()
  })

  it('keeps a restored round the server deleted without this device knowing', async () => {
    serverDeleted()
    // Fresh device: nothing local, so the restore cannot know about the delete.
    await importBackup(backupOf(synced()))
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect((await live()).map((r) => [r.id, r.notes])).toEqual([['r1~1', 'keep me']])
    expect(server.docs.get('r1~1')?.deletedAt).toBeUndefined()
    expect((await db.rounds.get('r1~1'))?.restored).toBeUndefined()
  })

  it('rewinds the cursor so an already-pulled server state is seen again', async () => {
    serverDeleted()
    await db.syncState.put({ id: 'sync', userId: USER, lastPulledTs: server.clock + 10 })
    await importBackup(backupOf(synced()))
    await sync(getToken, USER)
    expect((await live()).map((r) => r.id)).toEqual(['r1~1'])
  })

  it('lets a later delete from another device apply once the server has the round', async () => {
    await importBackup(backupOf(synced()))
    await sync(getToken, USER)
    const stored = server.docs.get('r1')!
    server.seed({ ...stored, version: stored.version + 1, deletedAt: '2026-07-20T00:00:00.000Z' })
    await sync(getToken, USER)
    expect(await live()).toEqual([])  })
})

describe('edits made while sync is running', () => {
  /** Run `during` after the server has accepted the first push, before the ack lands. */
  function interruptPush(during: () => Promise<unknown>) {
    const inner = global.fetch
    let done = false
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await inner(input, init)
      if (!done && String(input).includes('/api/sync/push')) {
        done = true
        await during()
      }
      return res
    }) as unknown as typeof fetch
  }

  it('keeps a score tapped mid-push and pushes it next time', async () => {
    await db.rounds.add(round({ id: 'r1' }))
    await useActiveRound.getState().load('r1')
    interruptPush(async () => {
      vi.setSystemTime(NOW_MS + 1000)
      useActiveRound.getState().patchHole(0, { score: 3 })
    })
    await sync(getToken, USER)
    expect(await db.rounds.get('r1')).toMatchObject({ dirty: 1, version: 1 })

    // The tap after the ack must not roll back the version the ack recorded.
    useActiveRound.getState().patchHole(0, { putts: 1 })
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect((await db.rounds.get('r1'))?.holes[0]).toMatchObject({ score: 3, putts: 1 })
    expect((server.docs.get('r1')?.holes as Round['holes'])[0]).toMatchObject({ score: 3, putts: 1 })
    useActiveRound.getState().clear()
  })

  it('keeps an edit dirty when the server rejects the older copy as invalid', async () => {
    await db.rounds.add(round({ id: 'bad' }))
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const push = String(input).includes('/api/sync/push')
      if (push) await db.rounds.update('bad', { notes: 'edited', updatedAt: 'later' })
      return {
        ok: true,
        status: 200,
        json: async () =>
          push ? { results: [{ id: 'bad', invalid: true }] } : { rounds: [], maxTs: 0 },
      } as unknown as Response
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    expect((await db.rounds.get('bad'))?.dirty).toBe(1)
  })

  it('keeps an unpushed edit through a full resync', async () => {
    await setSyncUser(USER)
    await db.syncState.put({ id: 'sync', userId: USER, lastPulledTs: server.nowMs - 91 * 86_400_000 })
    await db.rounds.add(round({ id: 'r1', owner: USER, version: 1, dirty: 1 }))
    // The push is rejected (server holds a newer base), leaving the edit pending,
    // and the resync that follows must not delete a row the server can't return.
    server.push = () => ({ results: [] })
    await sync(getToken, USER)
    expect(await db.rounds.get('r1')).toBeDefined()
  })
})

describe('a quiet account is not a stale device (§11.3)', () => {
  const LONG_AGO = NOW_MS - 200 * 86_400_000
  const old = (id: string, i = 0) =>
    server.docs.set(id, { ...round({ id }), version: 1, serverTs: LONG_AGO + i } as StoredDoc)
  const pulls = () =>
    (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) =>
      String(c[0]).includes('/api/sync/pull'),
    )

  it('keeps an unpushed edit when nothing has been written for 90+ days', async () => {
    old('r1')
    await sync(getToken, USER)
    await db.rounds.update('r1', { notes: 'new note', dirty: 1 })
    // The push fails, so the edit exists only here when the pull runs.
    const real = global.fetch
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/sync/push')) {
        return { ok: true, status: 200, json: async () => ({ results: [] }) } as unknown as Response
      }
      return real(input, init)
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    expect((await db.rounds.get('r1'))?.notes).toBe('new note')
    expect((await db.rounds.get('r1'))?.dirty).toBe(1)
  })

  it('finishes a first pull of more than one page of old rounds', async () => {
    for (let i = 0; i < 150; i += 1) old(`s${i}`, i)
    expect(await sync(getToken, USER)).toBe('synced')
    expect(await db.rounds.count()).toBe(150)
    expect(pulls()).toHaveLength(2)
  })
})

describe('a genuine full resync never destroys unpushed edits (§11.3)', () => {
  it('keeps dirty rounds and drops only clean ones the server no longer has', async () => {
    const stale = NOW_MS - 91 * 86_400_000
    await db.syncState.put({ id: 'sync', userId: USER, lastPulledTs: stale, syncedAt: stale })
    await db.rounds.bulkAdd([
      round({ id: 'gone', owner: USER, version: 1, dirty: 0 }),
      round({ id: 'unpushed', owner: USER, version: 1, dirty: 1, notes: 'keep' }),
    ])
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const payload = url.pathname.endsWith('push')
        ? { results: [] }
        : server.pull(
            Number(url.searchParams.get('since')),
            '',
            100,
            Number(url.searchParams.get('syncedAt') ?? 0),
          )
      return { ok: true, status: 200, json: async () => payload } as unknown as Response
    }) as unknown as typeof fetch

    expect(await sync(getToken, USER)).toBe('synced')
    expect(await db.rounds.get('gone')).toBeUndefined()
    expect((await db.rounds.get('unpushed'))?.notes).toBe('keep')
  })
})

describe('sign-out never silently destroys unpushed data (§11.5)', () => {
  it('deletes nothing while an account round has unpushed changes', async () => {
    await db.rounds.bulkAdd([
      round({ id: 'clean', owner: USER, version: 1, dirty: 0 }),
      round({ id: 'edited', owner: USER, version: 1, dirty: 1, notes: 'only here' }),
    ])
    expect(await clearAccountRounds()).toBe(1)
    expect((await db.rounds.get('edited'))?.notes).toBe('only here')
    expect(await db.rounds.get('clean')).toBeDefined()
  })

  it('discards them once the golfer has chosen to', async () => {
    await db.rounds.add(round({ id: 'edited', owner: USER, version: 1, dirty: 1 }))
    expect(await clearAccountRounds({ discardUnsynced: true })).toBe(0)
    expect(await db.rounds.count()).toBe(0)
  })
})

describe('conflicting and re-sent edits lose nothing', () => {
  const live = async () =>
    (await db.rounds.toArray()).filter((r) => !r.deletedAt).sort((a, b) => a.id.localeCompare(b.id))
  const notes = async () => (await live()).map((r) => [r.id, r.notes])
  const mine = () =>
    round({ owner: USER, version: 1, dirty: 1, notes: 'mine', updatedAt: '2026-07-02T00:00:00.000Z' })
  const theirs = () => ({ ...round({ notes: 'theirs' }), version: 2 })

  it('keeps both when another device changed the same round', async () => {
    server.seed(theirs())
    await db.rounds.add(mine())
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(await notes()).toEqual([
      ['r1', 'theirs'],
      ['r1~1', 'mine'],
    ])
    expect(server.docs.get('r1~1')?.notes).toBe('mine')
    expect((await db.rounds.get('r1~1'))?.dirty).toBe(0)
  })

  it('keeps a second conflict beside the first copy', async () => {
    server.seed({ ...round({ notes: 'earlier copy' }), id: 'r1~1', version: 1 })
    server.seed(theirs())
    await db.rounds.add(mine())
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect((await live()).map((r) => r.notes).sort()).toEqual(['earlier copy', 'mine', 'theirs'])
  })

  it('keeps an unpushed note on a round another device deleted', async () => {
    server.seed({ ...round(), version: 2, deletedAt: '2026-07-10T00:00:00.000Z' })
    await db.rounds.add(mine())
    await sync(getToken, USER)
    expect(await notes()).toEqual([['r1~1', 'mine']])
    expect(server.docs.get('r1')?.deletedAt).toBeDefined()
  })

  it('does not bring back a deleted round that had no unpushed change', async () => {
    server.seed({ ...round(), version: 2, deletedAt: '2026-07-10T00:00:00.000Z' })
    await db.rounds.add(round({ owner: USER, version: 1, dirty: 1 }))
    await sync(getToken, USER)
    expect(await live()).toEqual([])
  })

  it('keeps an edit made after a push whose reply was lost, without copying', async () => {
    await db.rounds.add(round({ notes: 'first' }))
    const real = global.fetch
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init)
      if (String(input).includes('/api/sync/push')) throw new Error('reply lost')
      return res
    }) as unknown as typeof fetch
    expect(await sync(getToken, USER)).toBe('error')
    global.fetch = real
    await db.rounds.update('r1', { notes: 'second', updatedAt: '2026-07-02T00:00:00.000Z' })
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(await notes()).toEqual([['r1', 'second']])
    expect(server.docs.get('r1')?.notes).toBe('second')
  })

  it('does not resurrect a round deleted while the sync was in flight', async () => {
    server.seed(theirs())
    await db.rounds.add(mine())
    const real = global.fetch
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/sync/pull')) {
        await db.rounds.update('r1', { deletedAt: '2026-07-10T00:00:00.000Z', dirty: 1 })
      }
      return real(input, init)
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    global.fetch = real
    await sync(getToken, USER)
    expect(server.docs.get('r1')?.deletedAt).toBeDefined()
    expect((await db.rounds.get('r1'))?.deletedAt).toBeDefined()
  })

  it('keeps the only copy of a refused round when the server has an older one', async () => {
    server.seed(theirs())
    await db.rounds.add(round({ owner: 'local', version: 1, dirty: 0, notes: 'only copy' }))
    await sync(getToken, USER)
    expect((await live()).map((r) => r.notes)).toContain('only copy')
  })

  it('takes the newer server copy over an old restored backup without duplicating', async () => {
    server.seed({ ...round({ notes: 'newer', updatedAt: '2026-07-05T00:00:00.000Z' }), version: 3 })
    await importBackup({ courses: [], profile: null, rounds: [round({ version: 1, owner: USER })] })
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(await notes()).toEqual([['r1', 'newer']])
  })

  it('never pushes one account’s unpushed rounds into another', async () => {
    await db.rounds.add(round({ id: 'alice', owner: 'auth0|alice', version: 1, dirty: 1 }))
    await sync(getToken, 'auth0|bob')
    expect(server.docs.has('alice')).toBe(false)
    expect((await db.rounds.get('alice'))?.owner).toBe('auth0|alice')
  })
})

describe('clearing for sign-out', () => {
  beforeEach(async () => {
    await db.rounds.add(round({ id: 'r1', owner: USER, version: 1, dirty: 1, notes: 'n' }))
    server.seed({ ...round(), version: 1 })
  })

  it('pushes outstanding changes first, then clears', async () => {
    expect(await clearForSignOut(getToken, USER)).toBe(0)
    expect(server.docs.get('r1')?.notes).toBe('n')
    expect(await db.rounds.count()).toBe(0)
  })

  it('keeps everything when the push fails', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    expect(await clearForSignOut(getToken, USER)).toBe(1)
    expect((await db.rounds.get('r1'))?.notes).toBe('n')
    clearSyncContext() // cancel the resumed background sync
  })
})

describe('faults found by multi-device simulation', () => {
  const seedAt = (doc: Partial<Round>) => {
    server.seed({ ...round(doc), id: doc.id ?? 'r1' })
    const stored = server.docs.get(doc.id ?? 'r1')!
    stored.serverUpdatedAt = new Date(stored.serverTs).toISOString()
  }
  const notes = async () =>
    (await db.rounds.toArray()).filter((r) => !r.deletedAt).map((r) => r.notes).sort()

  it('keeps a note typed after a restore when the server copy is newer still', async () => {
    seedAt({ version: 2, notes: 'theirs', updatedAt: '2026-07-20T00:00:00.000Z' })
    await importBackup({ courses: [], profile: null, rounds: [round()] })
    await updateRoundNotes('r1', 'typed after restore')
    server.docs.get('r1')!.updatedAt = '2026-07-29T00:00:00.000Z'
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(await notes()).toEqual(['theirs', 'typed after restore'])
  })

  it('never hands a round already offered to one account to the next', async () => {
    await db.rounds.add(round())
    global.fetch = vi.fn(async () => {
      throw new Error('reply lost')
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    // Sign-out must now treat it as this account's unsynced round.
    expect(await clearAccountRounds()).toBe(1)
    installFetch(server)
    await sync(getToken, 'auth0|someone-else')
    expect(server.docs.has('r1')).toBe(false)
  })

  it('gives a round saved while signed in to that account, even offline', async () => {
    await setSyncUser(USER)
    await db.rounds.add(round({ status: 'draft' }))
    await finalizeRound('r1')
    expect(await clearAccountRounds()).toBe(1)
    await sync(getToken, 'auth0|someone-else')
    expect(server.docs.has('r1')).toBe(false)
  })

  it('does not bring a deleted round back when its first push reply was lost', async () => {
    await db.rounds.add(round())
    const real = global.fetch
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      await real(input, init)
      throw new Error('reply lost')
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    await deleteRound('r1')
    global.fetch = real
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(await notes()).toEqual([])
    expect(server.docs.get('r1')?.deletedAt).toBeDefined()
  })
})

describe('faults found by reviewing the pull rules', () => {
  const live = async () => (await db.rounds.toArray()).filter((r) => !r.deletedAt)
  const notes = async () => (await live()).map((r) => r.notes).sort()
  const at = (day: string) => `2026-07-${day}T00:00:00.000Z`

  it('does not let a kept conflict copy yield to another copy under its new id', async () => {
    server.seed({ ...round({ notes: 'first copy' }), id: 'r1~1', version: 1 })
    server.seed({ ...round({ notes: 'theirs' }), version: 2 })
    // Another device's copy, later in the same pull than the conflict.
    server.seed({ ...round({ notes: 'third copy', updatedAt: at('20') }), id: 'r1~2', version: 1 })
    await db.rounds.add(
      round({ owner: USER, version: 1, notes: 'mine', updatedAt: at('02') }),
    )
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(await notes()).toEqual(['first copy', 'mine', 'theirs', 'third copy'])
  })

  it('keeps a restored copy of a deleted round beside a different copy under the same id', async () => {
    server.seed({ ...round(), version: 2, deletedAt: at('10') })
    server.seed({ ...round({ notes: 'their copy', updatedAt: at('20') }), id: 'r1~1', version: 1 })
    await db.rounds.add(round({ owner: USER, version: 2, dirty: 0, deletedAt: at('10') }))
    await importBackup({ courses: [], profile: null, rounds: [round({ notes: 'backed up' })] })
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(await notes()).toEqual(['backed up', 'their copy'])
  })

  it('still recognises its own lost write after many failed retries of a later edit', async () => {
    await db.rounds.add(round({ notes: 'first' }))
    const real = global.fetch
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      await real(input, init)
      throw new Error('reply lost')
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    await updateRoundNotes('r1', 'second')
    global.fetch = vi.fn(async () => {
      throw new Error('no signal')
    }) as unknown as typeof fetch
    for (let i = 0; i < 12; i++) await sync(getToken, USER)
    global.fetch = real
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(await notes()).toEqual(['second'])
    expect(server.docs.get('r1')?.notes).toBe('second')
  })

  it('keeps the cursor rewind of a restore made while a pull was in flight', async () => {
    server.seed({ ...round({ notes: 'theirs', updatedAt: at('20') }), version: 2 })
    await db.syncState.put({
      id: 'sync',
      userId: USER,
      lastPulledTs: server.clock + 1000,
      syncedAt: NOW_MS,
    })
    const real = global.fetch
    let restored = false
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await real(input, init)
      if (!restored && String(input).includes('sync/pull')) {
        restored = true
        await importBackup({
          courses: [],
          profile: null,
          rounds: [round({ owner: USER, version: 1, notes: 'theirs' })],
        })
      }
      return response
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(await db.rounds.get('r1')).toMatchObject({ version: 2, dirty: 0, notes: 'theirs' })
  })
})

describe('several devices keeping copies of one round', () => {
  const devices = new Map<string, Round[]>()
  const states = new Map<string, unknown[]>()
  let current = ''
  let tick = 0

  async function use(name: string) {
    if (current) {
      devices.set(current, await db.rounds.toArray())
      states.set(current, await db.syncState.toArray())
    }
    await db.rounds.clear()
    await db.syncState.clear()
    await db.rounds.bulkPut(devices.get(name) ?? [])
    await db.syncState.bulkPut((states.get(name) ?? []) as never)
    current = name
  }
  const syncAs = async (name: string) => {
    await use(name)
    await sync(getToken, USER)
  }
  const type = async (name: string, notes: string) => {
    await use(name)
    vi.setSystemTime(NOW_MS + ++tick * 1000)
    await updateRoundNotes('r1', notes)
  }
  const serverNotes = () =>
    [...server.docs.values()].filter((d) => !d.deletedAt).map((d) => d.notes)

  /** A, B and C hold r1 and a kept copy of it, r1~1. */
  async function threeDevicesWithACopy() {
    devices.clear()
    states.clear()
    current = ''
    await db.rounds.add(round({ notes: 'start' }))
    current = 'A'
    for (const d of ['A', 'B', 'C']) await syncAs(d)
    await type('A', 'a1')
    await type('B', 'b1')
    for (const d of ['A', 'B', 'A', 'C']) await syncAs(d)
  }

  it.each([false, true])('keeps every note (original deleted elsewhere: %s)', async (deleted) => {
    await threeDevicesWithACopy()
    await type('A', 'AAA')
    await type('B', 'BBB')
    await type('C', 'CCC')
    if (deleted) {
      const { serverTs, ...doc } = server.docs.get('r1')!
      void serverTs
      server.seed({ ...doc, version: doc.version + 1, deletedAt: '2026-07-20T00:00:00.000Z' })
    }
    for (const d of ['A', 'C', 'B', 'A', 'C', 'B']) await syncAs(d)
    expect(serverNotes()).toEqual(expect.arrayContaining(['AAA', 'BBB', 'CCC']))
  })

  it('does not mark an edit as a restored backup when its copy id is taken', async () => {
    await threeDevicesWithACopy()
    await type('A', 'AAA')
    await type('B', 'BBB')
    await syncAs('A')
    await use('B')
    // The push that would follow the pull fails, so the row can be inspected.
    const real = global.fetch
    let pushes = 0
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/sync/push') && ++pushes > 1) throw new Error('offline')
      return real(input, init)
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    const mine = await db.rounds.filter((r) => r.notes === 'BBB').first()
    expect(mine?.id).toBe('r1~2')
    expect(mine?.restored).toBeUndefined()
  })
})

describe('a hand-entered course numbered differently on two devices', () => {
  const manual = { courseName: 'Back Field', clubName: 'Back Field', courseId: 'manual-1' }

  it('does not turn one round into two', async () => {
    // Saved on this device under manual-2, and on the other under manual-1.
    server.seed({ ...round({ ...manual, updatedAt: '2026-07-02T00:00:00.000Z' }), version: 1 })
    await db.rounds.add(round({ ...manual, courseId: 'manual-2' }))
    await sync(getToken, USER)
    await sync(getToken, USER)
    const rows = await db.rounds.toArray()
    expect(rows.map((r) => [r.id, r.courseId])).toEqual([['r1', 'manual-2']])
    expect([...server.docs.keys()]).toEqual(['r1'])
  })

  it('keeps this device pointing at its own course when the other copy wins', async () => {
    server.seed({ ...round({ ...manual, notes: 'theirs' }), version: 2 })
    await db.rounds.add(
      round({ ...manual, courseId: 'manual-2', owner: USER, version: 1, dirty: 0 }),
    )
    await sync(getToken, USER)
    expect(await db.rounds.get('r1')).toMatchObject({ courseId: 'manual-2', notes: 'theirs' })
  })
})

/** Several phones on one account, each with its own store, sharing the server. */
function phones() {
  const saved = new Map<string, { rounds: Round[]; state: unknown[] }>()
  let current = ''
  let tick = 0
  const use = async (name: string) => {
    if (current) {
      saved.set(current, {
        rounds: await db.rounds.toArray(),
        state: await db.syncState.toArray(),
      })
    }
    await db.rounds.clear()
    await db.syncState.clear()
    await db.rounds.bulkPut(saved.get(name)?.rounds ?? [])
    await db.syncState.bulkPut((saved.get(name)?.state ?? []) as never)
    current = name
  }
  const later = () => vi.setSystemTime(NOW_MS + ++tick * 1000)
  return {
    use,
    later,
    async syncAs(name: string) {
      await use(name)
      later()
      await sync(getToken, USER)
    },
    /** A and B both hold the synced round r1. */
    async share(overrides: Partial<Round> = {}) {
      current = 'A'
      await db.rounds.add(round(overrides))
      for (const name of ['A', 'B']) await this.syncAs(name)
    },
    async live() {
      return (await db.rounds.toArray())
        .filter((r) => !r.deletedAt)
        .map((r) => [r.id, r.holes.map((h) => h.score ?? null), r.notes ?? ''])
        .sort()
    },
  }
}

const serverLive = () =>
  [...server.docs.values()]
    .filter((d) => !d.deletedAt)
    .map((d) => [d.id, (d as unknown as Round).holes.map((h) => h.score ?? null), d.notes ?? ''])
    .sort()

const card = (...scores: (number | undefined)[]) =>
  scores.map((score, i) => ({
    holeNumber: i + 1,
    par: 4,
    handicap: i + 1,
    yardage: 400,
    ...(score === undefined ? {} : { score }),
  }))

const score = (index: number, value: number) =>
  updateHolesInRound('r1', [{ index, patch: { score: value } }])

const backupOfThisPhone = async () =>
  JSON.stringify({ app: 'golftrax', schemaVersion: 1, data: { rounds: await db.rounds.toArray() } })

const restore = async (file: string) => importBackup(parseBackup(file).backup.data)

describe('identical copies of a round converge to one', () => {
  /** B changes hole 1 offline and its backup is restored on A: A keeps both. */
  async function restoredOnA() {
    const p = phones()
    await p.share({ holes: card(4) })
    await p.use('B')
    p.later()
    await score(0, 7)
    const file = await backupOfThisPhone()
    await p.use('A')
    await restore(file)
    expect(await p.live()).toEqual([
      ['r1', [4], ''],
      ['r1~1', [7], ''],
    ])
    return p
  }

  it.each([
    ['B', 'A', 'B', 'A'],
    ['A', 'B', 'A', 'B'],
  ])('after a restore, syncing %s %s %s %s', async (...order) => {
    const p = await restoredOnA()
    for (const name of order) await p.syncAs(name)
    const one = [['r1', [7], '']]
    expect(serverLive()).toEqual(one)
    for (const name of ['A', 'B', 'C']) {
      await p.syncAs(name)
      expect(await p.live()).toEqual(one)
    }
  })

  it('keeps an edit made to the spare copy elsewhere', async () => {
    const p = await restoredOnA()
    await p.syncAs('A') // sends r1~1
    await p.syncAs('C')
    p.later()
    await updateRoundNotes('r1~1', 'mine')
    await p.syncAs('B') // r1 catches up on the server
    await p.syncAs('A') // removes the spare
    for (const name of ['C', 'A', 'B', 'C']) await p.syncAs(name)
    expect(serverLive().map((r) => [r[1], r[2]])).toEqual(
      expect.arrayContaining([
        [[7], ''],
        [[7], 'mine'],
      ]),
    )
    expect(serverLive()).toHaveLength(2)
  })

  it('keeps one when the original is deleted on a phone that had not heard', async () => {
    const p = await restoredOnA()
    await p.syncAs('A')
    await p.syncAs('C') // holds r1 = 4 and r1~1 = 7
    p.later()
    await deleteRound('r1') // the golfer keeps the 7
    await p.syncAs('B')
    await p.syncAs('A')
    for (const name of ['C', 'A', 'B', 'C']) await p.syncAs(name)
    expect(serverLive().map((r) => r[1])).toEqual([[7]])
    expect((await p.live()).map((r) => r[1])).toEqual([[7]])
  })

  it('adds nothing when the same backup is restored again', async () => {
    const p = await restoredOnA()
    await p.use('B')
    const file = await backupOfThisPhone()
    for (const name of ['B', 'A', 'B', 'A']) await p.syncAs(name)
    await restore(file)
    expect(await p.live()).toEqual([['r1', [7], '']])
  })

  it('brings a removed copy back for an edit that was on its way to it', async () => {
    const p = await restoredOnA()
    await p.syncAs('A')
    await p.syncAs('B')
    await p.syncAs('A')
    expect(await p.live()).toEqual([['r1', [7], '']])
    p.later()
    await updateRoundNotes('r1~1', 'typed late')
    await p.syncAs('A')
    await p.syncAs('A')
    expect(serverLive().map((r) => r[2]).sort()).toEqual(['', 'typed late'])
  })

  it('removes a saved draft copy that says the same as the saved round', async () => {
    await db.rounds.add(round({ holes: card(4) }))
    await db.rounds.add(round({ id: 'r1~1', status: 'draft', holes: card(4) }))
    await finalizeRound('r1~1')
    expect((await db.rounds.toArray()).filter((r) => !r.deletedAt).map((r) => r.id)).toEqual(['r1'])
    await sync(getToken, USER)
    await sync(getToken, USER)
    expect(serverLive().map((r) => r[0])).toEqual(['r1'])
  })
})

describe('a note added elsewhere survives a restore and a later sync', () => {
  it('is not mistaken for this phone own write', async () => {
    const p = phones()
    await p.share({ holes: card(4, undefined) })
    await p.use('B')
    p.later()
    await updateRoundNotes('r1', 'FROM-B')
    await p.syncAs('B')

    await p.use('A')
    p.later()
    await score(1, 5)
    const online = global.fetch
    global.fetch = vi.fn(async () => {
      throw new Error('no signal')
    }) as unknown as typeof fetch
    await sync(getToken, USER)
    global.fetch = online
    const file = await backupOfThisPhone()

    await p.use('B')
    await restore(file)
    await p.syncAs('B')

    await p.use('A')
    p.later()
    await updateRoundNotes('r1', 'FROM-A')
    await p.syncAs('A')
    await p.syncAs('A')

    expect(serverLive().map((r) => r[2]).sort()).toEqual(['FROM-A', 'FROM-B'])
  })
})

describe('signing out with another account rounds on the device', () => {
  it('neither warns about nor deletes what this account cannot push', async () => {
    await setSyncUser(USER)
    await db.rounds.add(round({ id: 'theirs', owner: 'auth0|other', dirty: 1 }))
    await db.rounds.add(round({ id: 'mine', owner: USER, version: 1, dirty: 0 }))
    server.seed({ id: 'mine', version: 1 })
    expect(await clearForSignOut(getToken, USER)).toBe(0)
    expect((await db.rounds.toArray()).map((r) => r.id)).toEqual(['theirs'])
  })
})
