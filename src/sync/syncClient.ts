/**
 * The client sync engine (PHASE2.md §6). Orchestrates a best-effort, idempotent
 * push-then-pull round-trip against `/api/sync/*`, applying the pure decisions
 * from `@/domain/sync` and persisting the pull cursor transactionally with the
 * pulled changes (§11.4). Only completed rounds sync; drafts stay device-local
 * (§11.11).
 *
 * All reconciliation math lives in the pure module; this file is the Dexie +
 * fetch glue. It never throws to its callers — failures resolve to a status.
 */
import { db } from '@/db/db'
import { removeDuplicateRounds } from '@/db/duplicates'
import type { Round } from '@/db/types'
import {
  applyPull,
  pushableRounds,
  reconcilePushAck,
  reconcilePushReject,
  sentMark,
  toSyncPayload,
  SYNC_PAGE_LIMIT,
  TOMBSTONE_TTL_DAYS,
  type PushAck,
  type SyncRound,
} from '@/domain/sync'
import { asCopy, sameContent } from '@/domain/restore'
import { getSyncState } from './syncState'
import { useSyncStore, type SyncStatus } from './syncStore'

export type GetToken = () => Promise<string | null>

interface PushResponse {
  results: (PushAck & { invalid?: boolean })[]
}
interface PullResponse {
  rounds?: SyncRound[]
  maxTs?: number
  maxId?: string
  hasMore?: boolean
  resync?: boolean
  serverNow?: number
}

/** A hung request must not hold up sync (or sign-out) for ever. */
const REQUEST_TIMEOUT_MS = 20_000

async function apiFetch(path: string, token: string, init?: RequestInit): Promise<Response> {
  return fetch(`/api/${path}`, {
    ...init,
    signal: AbortSignal.timeout?.(REQUEST_TIMEOUT_MS),
    headers: {
      ...(init?.headers ?? {}),
      // Azure Static Web Apps reserves and overwrites the `Authorization`
      // header on requests to its managed functions, so the Auth0 bearer never
      // reaches the backend. Send it in a custom header SWA forwards untouched;
      // the backend reads this first (and still falls back to Authorization for
      // local proxy-mode dev, where nothing rewrites it).
      'X-GolfTrax-Authorization': `Bearer ${token}`,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  })
}

/**
 * Mark every local-only completed round dirty so the first push after sign-in
 * adopts it into the account (anonymous → account merge, §6.4). Idempotent.
 */
export async function prepareMerge(): Promise<void> {
  await db.rounds
    .filter((r) => r.owner === 'local' && r.status === 'complete' && !r.deduped)
    .modify({ dirty: 1 })
}

/**
 * Push all completed dirty rounds, paging at the 100-record cap (§11.8). The
 * removal of a duplicate is only sent straight after a pull (`removals`), which
 * has had the chance to call it off.
 */
async function pushChanges(token: string, userId: string, removals = false): Promise<void> {
  const dirty = await db.rounds.where('dirty').equals(1).toArray()
  const pushable = pushableRounds(dirty, userId).filter((r) => removals || !r.deduped)
  for (let i = 0; i < pushable.length; i += SYNC_PAGE_LIMIT) {
    const page = pushable.slice(i, i + SYNC_PAGE_LIMIT)
    // Snapshot the compare-and-clear keys at send time (§11.4).
    const snapshots = new Map(
      page.map((r) => [r.id, { updatedAt: r.updatedAt, deletedAt: r.deletedAt }]),
    )
    const marks = new Map(page.map((r) => [r.id, sentMark(r)]))
    // Record what is about to be sent, in case the reply never arrives. The
    // server may hold it from here on, so it is this account's round now.
    await db.rounds
      .where('id')
      .anyOf(page.map((r) => r.id))
      .modify((r) => {
        // Retries of one edit take one slot, so they can't push out an earlier
        // copy that did arrive.
        // Bare times from an older version can't be told apart from another
        // device's copy, so they go: at worst that keeps one copy too many.
        const mark = marks.get(r.id)!
        const earlier = (r.sent ?? []).filter((s) => s !== mark && s.includes('\n'))
        r.sent = [...earlier, mark].slice(-10)
        if (!r.owner || r.owner === 'local') r.owner = userId
      })
    const res = await apiFetch('sync/push', token, {
      method: 'POST',
      body: JSON.stringify({ rounds: page.map(toSyncPayload) }),
    })
    if (!res.ok) throw new Error(`push failed: ${res.status}`)
    const { results } = (await res.json()) as PushResponse

    await db.transaction('rw', db.rounds, async () => {
      for (const ack of results) {
        const current = (await db.rounds.get(ack.id)) ?? null
        if (!current) continue
        const snap = snapshots.get(ack.id)
        if (!snap) continue
        // Server rejected as structurally invalid — quarantine locally so we
        // stop re-pushing it every cycle, but keep it visible/exportable.
        const next = ack.invalid
          ? reconcilePushReject(snap, current)
          : reconcilePushAck(snap, current, ack, userId)
        if (next) await db.rounds.put(next)
      }
    })
  }
}

/** Store a revived copy under the first id in its chain that isn't deleted. */
async function putRevived(round: Round): Promise<boolean> {
  let candidate = round
  for (;;) {
    const existing = await db.rounds.get(candidate.id)
    if (!existing) break
    if (!existing.deletedAt && sameContent(existing, candidate)) return false // already here
    candidate = asCopy(candidate)
  }
  await db.rounds.put(candidate)
  return true
}

/**
 * Whether the copy that stayed, when a duplicate of it was removed, has since
 * been deleted by someone.
 */
async function keptCopyDeleted(id: string): Promise<boolean> {
  const seen = new Set<string>()
  let row = await db.rounds.get(id)
  while (row?.deduped && !seen.has(row.id)) {
    seen.add(row.id)
    row = await db.rounds.get(row.deduped)
  }
  return !!row?.deletedAt
}

/** Clean account rounds: the ones a full resync may drop if the server lacks them. */
function isSynced(r: Round, userId: string): boolean {
  return r.owner === userId && r.dirty !== 1 && r.version !== undefined
}

/**
 * Pull remote changes since the cursor and apply LWW, paging until drained.
 * Resolves true if it left rounds that still need pushing.
 *
 * A device too stale to trust a delta (§11.3) re-reads everything, and only once
 * that has finished drops the synced rounds the server no longer has. Unpushed
 * edits are never dropped, and a run that fails part-way drops nothing.
 */
async function pullChanges(token: string, userId: string, resync = false): Promise<boolean> {
  let needsPush = false
  const start = await getSyncState()
  const same = start.userId === userId
  // Keyset pagination over the server's total `(serverTs, id)` order. `sinceTs`
  // seeds from the persisted cursor (server-owned `serverTs`, epoch ms); the
  // empty `sinceId` on the first page makes the predicate re-see the whole
  // boundary timestamp (`serverTs >= since`, §11.9). Pages then advance by the
  // (serverTs, id) keyset — stable across requests and immune to the row-skip
  // that OFFSET paging suffers when rows share a timestamp. The persisted cursor
  // stays a single `lastPulledTs`; on crash the run restarts at it with an empty
  // sinceId and re-scans that timestamp (idempotent apply, §11.4).
  let sinceTs = same && !resync ? start.lastPulledTs : 0
  let sinceId = ''
  // How fresh this device is. State saved before `syncedAt` existed only has the
  // cursor, which is never later than the real sync time.
  const syncedAt = same && !resync ? (start.syncedAt ?? start.lastPulledTs) : 0
  const missing = new Set(
    resync
      ? (await db.rounds.filter((r) => isSynced(r, userId)).primaryKeys()).map(String)
      : [],
  )
  let startedAt: number | undefined
  // The cursor as this run last saw it. A restore rewinds it, possibly while a
  // page is in flight, and that must survive the rest of the run.
  let stored = same ? start.lastPulledTs : 0
  let rewound = false
  for (;;) {
    const res = await apiFetch(
      `sync/pull?since=${sinceTs}&sinceId=${encodeURIComponent(sinceId)}&limit=${SYNC_PAGE_LIMIT}&syncedAt=${syncedAt}`,
      token,
    )
    if (!res.ok) throw new Error(`pull failed: ${res.status}`)
    const data = (await res.json()) as PullResponse

    if (data.resync) {
      if (resync) throw new Error('pull failed: resync repeated')
      return pullChanges(token, userId, true)
    }

    startedAt ??= data.serverNow ?? Date.now()
    const remote = data.rounds ?? []
    const maxTs = data.maxTs ?? sinceTs
    // Apply changes AND advance the cursor in one transaction so a crash can
    // never leave the cursor ahead of the applied data (§11.4). The cursor only
    // moves forward (monotonic) even if a concurrent write already advanced it.
    await db.transaction('rw', db.rounds, db.syncState, async () => {
      for (const r of remote) {
        missing.delete(r.id)
        const local = (await db.rounds.get(r.id)) ?? null
        const { round, changed, revived } = applyPull(local, r, userId)
        if (changed) await db.rounds.put(round)
        if (changed && round.dirty === 1) needsPush = true
        if (revived && (await putRevived(revived))) needsPush = true
        // Removing a duplicate assumed its twin stayed. If the golfer had
        // deleted that one here, this one was the round they meant to keep.
        if (!revived && r.deduped && local && !local.deletedAt && round.deletedAt) {
          if (await keptCopyDeleted(r.deduped)) {
            if (await putRevived({ ...asCopy(local), owner: userId })) needsPush = true
          }
        }
      }
      if (!data.hasMore && missing.size) {
        await db.rounds
          .where('id')
          .anyOf([...missing])
          .filter((r) => isSynced(r, userId))
          .delete()
      }
      const current = await db.syncState.get('sync')
      const cursor = current?.userId === userId ? current : undefined
      rewound ||= cursor !== undefined && cursor.lastPulledTs < stored
      stored = rewound ? (cursor?.lastPulledTs ?? 0) : Math.max(cursor?.lastPulledTs ?? 0, maxTs)
      await db.syncState.put({
        id: 'sync',
        userId,
        lastPulledTs: stored,
        syncedAt: data.hasMore ? cursor?.syncedAt : startedAt,
      })
    })

    if (!data.hasMore) return needsPush
    sinceTs = maxTs
    sinceId = data.maxId ?? ''
  }
}

/**
 * Reap fully-synced tombstones once they pass the server's retention window
 * (PHASE2.md §5.2, §11.3). A tombstone that is `dirty=0` (already pushed) and
 * older than the TTL is hard-removed locally — matching the server's own TTL
 * GC. By then every device syncing within the window has seen the delete and
 * the pull cursor has advanced past it, so it won't be re-pulled. Dirty
 * tombstones (an unpushed delete) are kept until they sync.
 */
export async function reapTombstones(nowMs = Date.now()): Promise<void> {
  const cutoff = nowMs - TOMBSTONE_TTL_DAYS * 86_400_000
  await db.rounds
    .filter((r) => r.dirty !== 1 && !!r.deletedAt && Date.parse(r.deletedAt) < cutoff)
    .delete()
}

/**
 * Logout data rule (PHASE2.md §11.5). Clear every account-owned round (owner is
 * a userId) and reset the cursor; keep `owner === 'local'` rounds. This is what
 * makes sign-out safe on a shared device — one account's synced rounds never
 * linger into another's session.
 *
 * Synced rounds live on the server and re-pull on next sign-in. Unpushed changes
 * exist nowhere else, so while there are any this deletes nothing and resolves
 * to their count, unless the golfer has chosen to discard them. Resolves to 0
 * once cleared.
 */
export async function clearAccountRounds({
  discardUnsynced = false,
  userId,
}: { discardUnsynced?: boolean; userId?: string } = {}): Promise<number> {
  return db.transaction('rw', db.rounds, db.syncState, async () => {
    const signedIn = userId ?? (await db.syncState.get('sync'))?.userId
    const account = db.rounds.filter((r) => typeof r.owner === 'string' && r.owner !== 'local')
    // A removed duplicate that hasn't been sent holds nothing to lose.
    const unpushed = (r: Round) => r.dirty === 1 && !r.deduped
    // Another account's unpushed changes can't be sent from this session, and
    // exist nowhere else: they stay for that account, whatever is chosen here.
    const othersUnpushed = (r: Round) => !!signedIn && r.owner !== signedIn && unpushed(r)
    if (!discardUnsynced) {
      const unsynced = await account
        .clone()
        .filter((r) => unpushed(r) && !othersUnpushed(r))
        .count()
      if (unsynced) return unsynced
    }
    await account.filter((r) => !othersUnpushed(r)).delete()
    await db.syncState.put({ id: 'sync', userId: null, lastPulledTs: 0 })
    return 0
  })
}

// Single-flight: coalesce concurrent triggers into one in-flight round-trip.
let inFlight: Promise<SyncStatus> | null = null

async function runSync(getToken: GetToken, userId: string): Promise<SyncStatus> {
  const store = useSyncStore.getState()
  // Acquire the token in its own try so a provider that *rejects* is treated as
  // "no valid token" — the same case a null return covers (§9) — rather than
  // escaping as an unhandled rejection through the controller's un-`.catch`-ed
  // `void sync(...).then(...)`. A dead refresh token can surface either way, and
  // both route to `paused` (no backoff) so we never hot-loop an unrefreshable
  // token; only a genuine push/pull failure below is a backoff-worthy `error`.
  let token: string | null
  try {
    token = await getToken()
  } catch {
    token = null
  }
  if (!token) {
    // No valid token (offline/expired) — sync paused, app keeps working (§4).
    store.setStatus('paused')
    return 'paused'
  }
  store.setStatus('syncing')
  try {
    await pushChanges(token, userId)
    const needsPush = await pullChanges(token, userId)
    // Just after a pull is when copies are known to match the server's.
    await removeDuplicateRounds({ synced: true })
    const removals = await db.rounds
      .where('dirty')
      .equals(1)
      .filter((r) => !!r.deduped)
      .count()
    if (needsPush || removals) await pushChanges(token, userId, true)
    await reapTombstones()
    store.markSynced(Date.now())
    return 'synced'
  } catch {
    store.setStatus('error')
    return 'error'
  }
}

/** Resolves once no round-trip is in flight. */
export async function whenSyncIdle(): Promise<void> {
  await inFlight
}

/**
 * Run a push-then-pull round-trip for `userId`. Best-effort and idempotent;
 * concurrent calls coalesce into the single in-flight run. Resolves to the
 * final status so callers can drive retry/backoff.
 */
export function sync(getToken: GetToken, userId: string): Promise<SyncStatus> {
  if (inFlight) return inFlight
  inFlight = runSync(getToken, userId).finally(() => {
    inFlight = null
  })
  return inFlight
}
