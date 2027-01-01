/**
 * Telling a browser sign-in that is over from one that is merely out of reach.
 */

/**
 * Auth0's ways of saying the saved sign-in can't be renewed. Anything else (no
 * network, a timeout, an outage) passes, and must not ask anyone to sign in.
 */
const ENDED = new Set(['invalid_grant', 'missing_refresh_token', 'login_required'])

function hasEnded(err: unknown): boolean {
  const code = (err as { error?: unknown } | null)?.error
  return typeof code === 'string' && ENDED.has(code)
}

/** The token, or null if there is none to be had. Reports whether only signing in again can help. */
export async function readToken(
  fetchToken: () => Promise<string>,
  reportNeedsSignIn: (needed: boolean) => void,
): Promise<string | null> {
  try {
    const token = await fetchToken()
    reportNeedsSignIn(false)
    return token
  } catch (err) {
    if (hasEnded(err)) reportNeedsSignIn(true)
    return null
  }
}
