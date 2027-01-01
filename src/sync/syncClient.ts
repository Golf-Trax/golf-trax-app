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
import type { Round } from '@/db/types'
import {
  hasUnsaved,
  pushableRounds,
  reconcilePushAck,
  reconcilePushReject,
  sentMark,
  toSyncPayload,
  SYNC_PAGE_LIMIT,
  TOMBSTONE_TTL_DAYS,
  versionOf,
  type PushAck,
  type SyncRound,
} from '@/domain/sync'
import { authHeaders, saysAccountDeleted } from '@/api/accountApi'
import { accountReady, forgetSignIn, isSignedIn } from '@/db/accountRepo'
import { releaseCourses } from '@/db/courseHistory'
import {
  forgetScores,
  notifyScoresChanged,
  setScoresAside,
  storePulledRound,
} from '@/db/scoreRepo'
import { isAccountOwned, viewerId } from '@/db/visibleRounds'
import { apiFetch, untilAborted } from '@/native/http'
import { tokenFor } from './accountToken'
import { clearDeletionIntent, readDeletionIntent } from './deletionIntent'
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

/** The server says this account no longer exists (deleted from some device). */
class AccountDeletedError extends Error {}

async function syncFetch(
  path: string,
  token: string,
  signal: AbortSignal,
  init?: RequestInit,
): Promise<Response> {
  const request = new AbortController()
  const abort = () => request.abort()
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  const timer = setTimeout(abort, REQUEST_TIMEOUT_MS)
  let res: Response
  try {
    res = await apiFetch(`/api/sync/${path}`, {
      ...init,
      signal: request.signal,
      headers: authHeaders(token),
    })
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
  if (await saysAccountDeleted(res)) throw new AccountDeletedError()
  return res
}

/** The account was signed out, perhaps in another tab, so nothing may be stored for it. */
class SignedOutError extends Error {}

/**
 * Every write a sync makes goes through here, so one that was cancelled, or whose
 * account signed out in any tab, while a response was on its way can't put back
 * rounds that a sign-out or account deletion has just cleared.
 */
function store<T>(signal: AbortSignal, userId: string, write: () => Promise<T>): Promise<T> {
  return db.transaction('rw', roundTables(), async () => {
    if (signal.aborted) throw new Error('sync cancelled')
    if (!(await isSignedIn(userId))) throw new SignedOutError()
    return write()
  })
}

/** Rounds the server has refused as malformed since this page loaded. */
const refused = new Set<string>()

/**
 * Mark for upload every completed round the server lacks, wholly or in part: those
 * made with nobody signed in, which the first push adopts (anonymous → account
 * merge, §6.4), and `userId`'s own that it once refused, as a newer server may take them. Not
 * ones refused since this page loaded: this runs whenever the screen changes.
 */
export async function prepareMerge(userId?: string): Promise<void> {
  await db.rounds
    .filter(
      (r) =>
        r.status === 'complete' &&
        !refused.has(r.id) &&
        (r.owner === 'local' ||
          (userId !== undefined &&
            r.owner === userId &&
            hasUnsaved(r) &&
            // The deletion of a round the server never had is no news to it.
            wouldBeLost(r))),
    )
    .modify({ dirty: 1 })
}

/** Push all completed dirty rounds, paging at the 100-record cap (§11.8). */
async function pushChanges(token: string, userId: string, signal: AbortSignal): Promise<void> {
  const dirty = await db.rounds.where('dirty').equals(1).toArray()
  // Another account's unsaved rounds can be here (see `otherAccounts.ts`). They
  // are not this one's to upload.
  const pushable = pushableRounds(dirty, userId)
  for (let i = 0; i < pushable.length; i += SYNC_PAGE_LIMIT) {
    const page = pushable.slice(i, i + SYNC_PAGE_LIMIT)
    // Snapshot the compare-and-clear keys at send time (§11.4).
    const snapshots = new Map(page.map((r) => [r.id, r]))
    /** Rounds with an earlier push that was never answered. */
    const unanswered = new Set<string>()
    const marks = new Map(page.map((r) => [r.id, sentMark(r)]))
    // Adopted before it is sent, not when the answer comes: if that is lost, the
    // account may have the round, and nobody else may be given it (§11.5). What is
    // sent is noted too, to recognise it if it comes back in a pull.
    await store(signal, userId, async () => {
      await db.rounds
        .where('id')
        .anyOf(page.map((r) => r.id))
        .modify((r) => {
          // Retries of one edit take one slot, so they can't push out an earlier
          // copy that did arrive. Bare times from an older version can't be told
          // apart from another device's copy, so they go.
          const mark = marks.get(r.id)!
          const earlier = (r.sent ?? []).filter((s) => s !== mark && s.includes('\n'))
          r.sent = [...earlier, mark].slice(-10)
          // Until an answer comes, the server may or may not have this.
          if (r.base?.unsure) unanswered.add(r.id)
          if (r.base) r.base = { ...r.base, unsure: 1 }
          if (!isAccountOwned(r)) r.owner = userId
        })
    })
    const res = await syncFetch('push', token, signal, {
      method: 'POST',
      body: JSON.stringify({ rounds: page.map(toSyncPayload) }),
    })
    if (!res.ok) throw new Error(`push failed: ${res.status}`)
    const { results } = (await res.json()) as PushResponse

    await store(signal, userId, async () => {
      for (const ack of results) {
        const current = (await db.rounds.get(ack.id)) ?? null
        if (!current) continue
        const snap = snapshots.get(ack.id)
        if (!snap) continue
        // Server rejected as structurally invalid — quarantine locally so we
        // stop re-pushing it every cycle, but keep it visible/exportable, and
        // remember that what it holds is only here.
        const next = ack.invalid
          ? reconcilePushReject(snap, current, userId)
          : reconcilePushAck(snap, current, ack, userId)
        if (next && ack.invalid) refused.add(ack.id)
        if (next) await db.rounds.put(next)
        // Turned down, so nothing of ours went in unheard.
        if (!ack.accepted && !unanswered.has(ack.id)) {
          await db.rounds
            .where('id')
            .equals(ack.id)
            .modify((r) => void delete r.base?.unsure)
        }
      }
    })
  }
}

/** Clean account rounds: the ones a full resync may drop if the server lacks them. */
function isSynced(r: Round, userId: string): boolean {
  return r.owner === userId && !hasUnsaved(r)
}

/**
 * Pull remote changes since the cursor and apply LWW, paging until drained.
 * Returns whether any round now holds something the server should be sent.
 *
 * A device too stale to trust a delta (§11.3) re-reads everything, and only once
 * that has finished drops the synced rounds the server no longer has. Unpushed
 * edits are never dropped, and a run that fails part-way drops nothing.
 */
async function pullChanges(
  token: string,
  userId: string,
  signal: AbortSignal,
  seen = new Set<string>(),
  resync = false,
): Promise<boolean> {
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
  let cursorSeen = same ? start.lastPulledTs : 0
  let rewound = false
  let needsPush = false
  for (;;) {
    const res = await syncFetch(
      `pull?since=${sinceTs}&sinceId=${encodeURIComponent(sinceId)}&limit=${SYNC_PAGE_LIMIT}&syncedAt=${syncedAt}`,
      token,
      signal,
    )
    if (!res.ok) throw new Error(`pull failed: ${res.status}`)
    const data = (await res.json()) as PullResponse

    if (data.resync) {
      // Nothing more is done for an account that signed out meanwhile.
      await store(signal, userId, async () => {})
      if (resync) throw new Error('pull failed: resync repeated')
      return pullChanges(token, userId, signal, seen, true)
    }

    startedAt ??= data.serverNow ?? Date.now()
    const remote = data.rounds ?? []
    remote.forEach((r) => seen.add(r.id))
    const maxTs = data.maxTs ?? sinceTs
    // Apply changes AND advance the cursor in one transaction so a crash can
    // never leave the cursor ahead of the applied data (§11.4). The cursor only
    // moves forward (monotonic) even if a concurrent write already advanced it.
    const changed: string[] = []
    await store(signal, userId, async () => {
      for (const r of remote) {
        missing.delete(r.id)
        if (await storePulledRound(r, userId)) changed.push(r.id)
      }
      if (!data.hasMore && missing.size) {
        const gone = await db.rounds
          .where('id')
          .anyOf([...missing])
          .filter((r) => isSynced(r, userId))
          .primaryKeys()
        await db.rounds.bulkDelete(gone)
        changed.push(...gone.map(String))
      }
      const current = await db.syncState.get('sync')
      const cursor = current?.userId === userId ? current : undefined
      rewound ||= cursor !== undefined && cursor.lastPulledTs < cursorSeen
      cursorSeen = rewound
        ? (cursor?.lastPulledTs ?? 0)
        : Math.max(cursor?.lastPulledTs ?? 0, maxTs)
      await db.syncState.put({
        id: 'sync',
        userId,
        lastPulledTs: cursorSeen,
        syncedAt: data.hasMore ? cursor?.syncedAt : startedAt,
      })
    })

    changed.forEach(notifyScoresChanged)
    needsPush ||= remote.some((r) => changed.includes(r.id))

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
 * Logout data rule (PHASE2.md §11.5). Clear the rounds of the account signing out
 * and reset the cursor; keep `owner === 'local'` rounds. Those the server has
 * re-pull on next sign-in. Rounds waiting here for some other account stay, unseen:
 * the person signing out can't be asked about them.
 *
 * Does nothing if somebody other than `userId` is signed in by now, in another tab.
 *
 * The sign-in goes in the same transaction, so an app killed at any moment comes
 * back either signed in with its rounds or signed out without them.
 *
 * Their score logs go too, and each is marked `cleared`, or a watch still holding
 * one would hand it back to whoever uses the phone next (docs/MOBILE.md §5).
 *
 * Rounds and edits the server never got are lost here, so the UI goes through
 * `signOut.ts`, which tries to send them and asks first. Where it found nothing to
 * ask about, it passes `keepIfUnsaved`: should anything have been saved since,
 * nothing is cleared and the number of such rounds is returned. Otherwise 0.
 */
export async function clearAccountRounds(
  userId?: string,
  { keepIfUnsaved = false } = {},
): Promise<number> {
  cancelSync()
  await accountReady()
  let unsaved = 0
  const cleared = await db.transaction('rw', roundTables(), async () => {
    const leaving = await viewerId()
    if (userId && leaving && leaving !== userId) return []
    if (keepIfUnsaved) {
      unsaved = await db.rounds
        .filter((r) => r.owner === (userId ?? leaving) && isAccountOwned(r) && wouldBeLost(r))
        .count()
      if (unsaved) return []
    }
    const owned = await db.rounds
      .filter((r) => isAccountOwned(r) && r.owner === (userId ?? leaving))
      .toArray()
    const ids = owned.map((r) => r.id)
    await db.rounds.bulkDelete(ids)
    const gone = userId ?? leaving
    if (gone) await releaseCourses(gone)
    for (const r of owned) await setScoresAside(r.id, r.owner as string)
    await db.syncState.put({ id: 'sync', userId: null, lastPulledTs: 0 })
    await forgetSignIn()
    return ids
  })
  // One may have started while the transaction ran.
  cancelSync()
  cleared.forEach(notifyScoresChanged)
  return unsaved
}

/**
 * Whether clearing this account's copy of the round would lose something. The
 * deletion of a round the server cannot have is no loss.
 */
export function wouldBeLost(r: Round): boolean {
  return hasUnsaved(r) && (!r.deletedAt || versionOf(r) > 0 || !!r.sent?.length)
}

/** As it would be had it been made with nobody signed in, and known to no server. */
export function asLocal(round: Round): Round {
  const next: Round = { ...round, owner: 'local', dirty: 1 }
  delete next.version
  delete next.refused
  delete next.serverUpdatedAt
  delete next.restored
  delete next.sent
  delete next.base
  return next
}

/** Every table a change to stored rounds may touch, courses for when they were played. */
export const roundTables = () => [
  db.rounds,
  db.syncState,
  db.scoreOps,
  db.linkState,
  db.courses,
]

/** Delete rounds and their score logs, for good. Call inside a transaction over both. */
export async function removeRounds(ids: string[]): Promise<void> {
  await db.rounds.bulkDelete(ids)
  for (const id of ids) await forgetScores(id)
}

// Single-flight: coalesce concurrent triggers into one in-flight round-trip.
let inFlight: { promise: Promise<SyncStatus>; abort: AbortController } | null = null

/** Abandon the sync in progress, if any: it stores nothing from here on. */
export function cancelSync(): void {
  inFlight?.abort.abort()
}

/**
 * Wait for the sync in progress to end, cancelling it after `graceMs`. The grace
 * lets a push that has already left be answered rather than land on the server
 * after whatever the caller does next.
 */
export async function settleSync(graceMs: number): Promise<void> {
  const current = inFlight
  if (!current) return
  const timer = setTimeout(() => current.abort.abort(), graceMs)
  await current.promise
  clearTimeout(timer)
}

/** Mark rounds the account turned out not to have for upload, as if never synced. */
async function reclaimMissing(
  userId: string,
  seen: Set<string>,
  signal: AbortSignal,
): Promise<number> {
  return store(signal, userId, async () => {
    const missing = await db.rounds
      .filter((r) => r.owner === userId && !hasUnsaved(r) && !r.deletedAt && !seen.has(r.id))
      .toArray()
    await db.rounds.bulkPut(missing.map((r) => ({ ...asLocal(r), owner: userId })))
    return missing.length
  })
}

async function runSync(
  getToken: GetToken,
  userId: string,
  signal: AbortSignal,
): Promise<SyncStatus> {
  const ui = useSyncStore.getState()
  // Acquire the token in its own try so a provider that *rejects* is treated as
  // "no valid token" — the same case a null return covers (§9) — rather than
  // escaping as an unhandled rejection through the controller's un-`.catch`-ed
  // `void sync(...).then(...)`. A dead refresh token can surface either way, and
  // both route to `paused` (no backoff) so we never hot-loop an unrefreshable
  // token; only a genuine push/pull failure below is a backoff-worthy `error`.
  let token: string | null
  try {
    token = await untilAborted(tokenFor(userId, getToken), signal)
  } catch {
    token = null
  }
  // Cancelled: say nothing, whoever cancelled owns the status now.
  if (signal.aborted) return 'paused'
  if (!token) {
    // No valid token (offline, expired, or somebody else's) — sync paused, app keeps working (§4).
    ui.setStatus('paused')
    return 'paused'
  }
  ui.setStatus('syncing')
  try {
    // Signed in again after asking to delete this account and never hearing back.
    // If it was deleted, this is a new, empty one under the same id, and rounds
    // marked as saved to it are not. So look at everything it has, once.
    const doubted = (await readDeletionIntent(userId)) === 'keep'
    if (doubted) {
      await store(signal, userId, () =>
        db.syncState.put({ id: 'sync', userId, lastPulledTs: 0 }),
      )
    }
    const seen = new Set<string>()

    await pushChanges(token, userId, signal)
    // A merged round waits for no later sync: until it is pushed, this device
    // holds the only copy of some of its scores.
    let more = await pullChanges(token, userId, signal, seen)
    if (doubted && (await reclaimMissing(userId, seen, signal)) > 0) more = true
    if (more) await pushChanges(token, userId, signal)
    await reapTombstones()
    if (signal.aborted) return 'paused'
    await store(signal, userId, () => clearDeletionIntent(userId))
    ui.markSynced(Date.now())
    return 'synced'
  } catch (err) {
    if (signal.aborted) return 'paused'
    if (err instanceof SignedOutError) {
      ui.setStatus('paused')
      return 'paused'
    }
    if (err instanceof AccountDeletedError) {
      ui.setStatus('signed-out')
      return 'signed-out'
    }
    ui.setStatus('error')
    return 'error'
  }
}

/**
 * Run a push-then-pull round-trip for `userId`. Best-effort and idempotent;
 * concurrent calls coalesce into the single in-flight run. Resolves to the
 * final status so callers can drive retry/backoff; `signed-out` means the server
 * reported the account deleted.
 */
export function sync(getToken: GetToken, userId: string): Promise<SyncStatus> {
  if (inFlight) return inFlight.promise
  const abort = new AbortController()
  const promise = runSync(getToken, userId, abort.signal).finally(() => {
    inFlight = null
  })
  inFlight = { promise, abort }
  return promise
}
