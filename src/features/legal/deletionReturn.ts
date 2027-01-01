/**
 * Auth0 always returns a browser to the site's front page. Someone who signed in
 * in order to delete their account has to land back on `/delete-account`, and
 * without the app starting first: that would download every synced round to this
 * browser only for them to be deleted.
 */
const KEY = 'golftrax.resumeDeletion'
const VALID_MS = 60 * 60 * 1000

/** Call just before sending the browser away to sign in. */
export function rememberDeletion(now = Date.now()): void {
  try {
    localStorage.setItem(KEY, String(now))
  } catch {
    // Storage blocked: they land on the front page and open the link again.
  }
}

export function forgetDeletion(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing stored, then.
  }
}

/** Is this page load Auth0 returning from a sign-in that `/delete-account` started? */
export function isReturningToDelete(search: string, now = Date.now()): boolean {
  const params = new URLSearchParams(search)
  if (!params.has('state') || !(params.has('code') || params.has('error'))) return false
  try {
    const age = now - Number(localStorage.getItem(KEY) ?? NaN)
    return age >= 0 && age < VALID_MS
  } catch {
    return false
  }
}
