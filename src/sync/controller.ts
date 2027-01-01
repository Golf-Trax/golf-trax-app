/**
 * A tiny module-level bridge so non-React code (e.g. the finalize handler) can
 * request a sync without threading auth through props. {@link SyncManager} keeps
 * the context current as auth changes; everything else just calls
 * {@link triggerSync}.
 *
 * Also owns retry/backoff (PHASE2.md §8.3): a failed sync schedules an
 * exponential-backoff retry (5s → 5min cap); any success or explicit trigger
 * cancels the pending retry.
 */
import { sync, type GetToken } from './syncClient'
import { useSyncStore } from './syncStore'

interface SyncContext {
  getToken: GetToken
  userId: string
  /** The server says this account no longer exists. */
  onAccountDeleted?: () => void
}

let context: SyncContext | null = null

/**
 * Accounts being deleted from this device. Keyed by user
 * rather than a flag on the context because {@link SyncManager} remounts as the
 * user moves between screens and would set the context up afresh.
 */
const stopped = new Set<string>()

const RETRY_BASE_MS = 5_000
const RETRY_CAP_MS = 300_000
const RETRY_MAX_ATTEMPT = 6
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryAttempt = 0

/** Exponential backoff for retry attempt `n` (0-based), capped. */
export function backoffDelay(attempt: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt)
}

function cancelRetry(): void {
  retryAttempt = 0
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

function scheduleRetry(): void {
  if (retryTimer) return // one pending retry at a time
  const delay = backoffDelay(retryAttempt)
  retryAttempt = Math.min(retryAttempt + 1, RETRY_MAX_ATTEMPT)
  retryTimer = setTimeout(() => {
    retryTimer = null
    triggerSync()
  }, delay)
}

export function setSyncContext(
  getToken: GetToken,
  userId: string,
  onAccountDeleted?: () => void,
): void {
  context = { getToken, userId, onAccountDeleted }
}

/** Start no more syncs for this account until {@link allowSync}. */
export function stopSync(userId: string): void {
  stopped.add(userId)
  cancelRetry()
  useSyncStore.getState().setStatus('stopped')
}

export function allowSync(userId: string): void {
  stopped.delete(userId)
  useSyncStore.getState().setStatus('paused')
  triggerSync()
}

/**
 * The account has left this device. Its id may return (the server can give a
 * recreated account the old one), and must then be free to sync.
 */
export function forgetAccount(userId: string): void {
  stopped.delete(userId)
  if (context?.userId === userId) clearSyncContext()
  useSyncStore.getState().setStatus('signed-out')
}

export function isSyncStopped(userId: string): boolean {
  return stopped.has(userId)
}

export function clearSyncContext(): void {
  context = null
  cancelRetry()
}

/**
 * Fire-and-forget best-effort sync. No-op when signed out. When offline, sets
 * the status to "offline" rather than attempting a doomed request (§4, §6.5).
 * A transient failure schedules a backoff retry; success clears it.
 */
export function triggerSync(): void {
  if (!context || stopped.has(context.userId)) return
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    useSyncStore.getState().setStatus('offline')
    return
  }
  const { getToken, userId, onAccountDeleted } = context
  void sync(getToken, userId).then((status) => {
    // Only a hard error backs off; "paused" resumes via the online/interval
    // triggers once a token can be obtained again.
    if (status === 'error') scheduleRetry()
    else cancelRetry()
    if (status === 'signed-out') onAccountDeleted?.()
  })
}
