/**
 * Client for `DELETE /api/account`, plus the one answer every signed-in endpoint
 * can give once an account is gone: 410 `account_deleted`.
 */
import { apiFetch } from '@/native/http'

/**
 * Headers for a signed-in request. Azure Static Web Apps reserves and overwrites
 * `Authorization` on requests to its managed functions, so the bearer never
 * reaches the backend that way; it travels in a custom header SWA forwards
 * untouched. The backend reads that first and falls back to `Authorization` for
 * local proxy-mode dev, where nothing rewrites it.
 */
export function authHeaders(token: string): Record<string, string> {
  return {
    'X-GolfTrax-Authorization': `Bearer ${token}`,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }
}

/** Whether this response says the account was deleted (here or elsewhere). */
export async function saysAccountDeleted(res: Response): Promise<boolean> {
  if (res.status !== 410) return false
  try {
    return ((await res.json()) as { code?: string } | null)?.code === 'account_deleted'
  } catch {
    return false
  }
}

export type DeleteAccountOutcome =
  /** Confirmed gone. `identityRemoved` is false if the sign-in record survived. */
  | { kind: 'deleted'; identityRemoved: boolean }
  /** The server can't delete accounts yet; it did nothing. */
  | { kind: 'unavailable' }
  /** The token was refused; it did nothing. */
  | { kind: 'unauthorized' }
  /** It started and didn't finish. Asking again resumes it. */
  | { kind: 'incomplete' }
  /** No answer arrived, so it may or may not have happened. */
  | { kind: 'no-answer' }

export async function requestAccountDeletion(token: string): Promise<DeleteAccountOutcome> {
  let res: Response
  try {
    res = await apiFetch('/api/account', { method: 'DELETE', headers: authHeaders(token) })
  } catch {
    return { kind: 'no-answer' }
  }
  if (res.ok) {
    try {
      const body = (await res.json()) as { deleted?: { identity?: unknown } } | null
      // A 200 that isn't ours (a stray HTML page) proves nothing.
      if (!body?.deleted) return { kind: 'no-answer' }
      return { kind: 'deleted', identityRemoved: body.deleted.identity !== false }
    } catch {
      return { kind: 'no-answer' }
    }
  }
  if (await saysAccountDeleted(res)) return { kind: 'deleted', identityRemoved: true }
  if (res.status === 401 || res.status === 403) return { kind: 'unauthorized' }
  // 404/405: a server from before the endpoint existed.
  if (res.status === 503 || res.status === 404 || res.status === 405) return { kind: 'unavailable' }
  return { kind: 'incomplete' }
}
