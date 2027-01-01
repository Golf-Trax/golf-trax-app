/**
 * The Auth0-backed auth bridge, mounted ONLY for sync-enabled builds and loaded
 * via a dynamic import from `src/AppRoot.tsx` (PHASE2.md §10 — don't regress the
 * local-only experience: a local-only build never *executes* the Auth0 SDK; the
 * chunk is still emitted, but the bridge is only rendered when `syncConfig` is
 * set).
 *
 * It adapts `@auth0/auth0-react` into the app's uniform {@link AuthValue}
 * (see `./authContext`) and **reports** it upward via `onValue` rather than
 * wrapping the app. This lets `AppRoot` render the router — and paint the
 * first screen — immediately, while this heavy SDK chunk (mostly unused on the
 * first paint) loads in a sibling subtree. Once loaded, it pushes the live auth
 * value up to the always-mounted `AuthContext.Provider`, so the router never
 * remounts (which would flick the LCP element and defeat the point).
 *
 * Offline tolerance (§4): the client caches into localStorage and uses refresh
 * tokens, so a signed-in session survives reloads, and {@link AuthValue.getToken}
 * resolves to null (rather than throwing) when a token can't be obtained
 * offline — the caller treats that as "sync paused".
 */
import { useEffect, useState } from 'react'
import { Auth0Provider, useAuth0 } from '@auth0/auth0-react'
import type { SyncConfig } from './authConfig'
import type { AuthValue } from './authContext'
import { readToken } from './webSession'

/**
 * Set when the session was ended for a deleted account. Auth0 may still hold a
 * browser session for it, which would sign the user straight back in to an
 * account that isn't there, so the next sign-in has to ask for an email again.
 */
const ASK_AGAIN_KEY = 'golftrax.auth.askAgain'

function askAgain(): boolean {
  try {
    return localStorage.getItem(ASK_AGAIN_KEY) !== null
  } catch {
    return false
  }
}

function setAskAgain(on: boolean): void {
  try {
    if (on) localStorage.setItem(ASK_AGAIN_KEY, '1')
    else localStorage.removeItem(ASK_AGAIN_KEY)
  } catch {
    // Storage blocked: sign-in simply behaves as usual.
  }
}

/**
 * Lives inside {@link Auth0Provider} (so `useAuth0` works) but renders nothing —
 * it exists only to derive the app's {@link AuthValue} and report it upward.
 * `useAuth0()` returns a fresh object only when the auth state actually changes,
 * so the effect fires (and reports) exactly on those transitions.
 */
function AuthReporter({ onValue }: { onValue: (value: AuthValue) => void }) {
  const a0 = useAuth0()
  const [needsSignIn, setNeedsSignIn] = useState(false)
  useEffect(() => {
    if (a0.isAuthenticated) setAskAgain(false)
  }, [a0.isAuthenticated])
  useEffect(() => {
    onValue({
      isConfigured: true,
      isLoading: a0.isLoading,
      isAuthenticated: a0.isAuthenticated,
      userId: a0.user?.sub ?? null,
      email: a0.user?.email ?? null,
      login: () =>
        void (askAgain()
          ? a0.loginWithRedirect({ authorizationParams: { prompt: 'login' } })
          : needsSignIn
            ? a0.loginWithRedirect({ authorizationParams: { login_hint: a0.user?.email } })
            : a0.loginWithRedirect()),
      logout: () =>
        void a0.logout({ logoutParams: { returnTo: window.location.origin } }),
      endSession: async () => {
        setAskAgain(true)
        await a0.logout({ openUrl: false })
      },
      needsSignIn: a0.isAuthenticated && needsSignIn,
      // No network / expired refresh → "sync paused", never a thrown error.
      getToken: () => readToken(() => a0.getAccessTokenSilently(), setNeedsSignIn),
    })
  }, [a0, needsSignIn, onValue])
  return null
}

export default function Auth0Root({
  config,
  onValue,
}: {
  config: SyncConfig
  onValue: (value: AuthValue) => void
}) {
  return (
    <Auth0Provider
      domain={config.domain}
      clientId={config.clientId}
      authorizationParams={{
        redirect_uri: window.location.origin,
        audience: config.audience,
      }}
      cacheLocation="localstorage"
      useRefreshTokens
    >
      <AuthReporter onValue={onValue} />
    </Auth0Provider>
  )
}
