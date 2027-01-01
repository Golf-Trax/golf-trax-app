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
 * Offline tolerance (§4): the client caches into IndexedDB and uses refresh
 * tokens, so a signed-in session survives reloads, and {@link AuthValue.getToken}
 * resolves to null (rather than throwing) when a token can't be obtained
 * offline — the caller treats that as "sync paused".
 */
import { useEffect, useRef, useState } from 'react'
import { Auth0Provider, useAuth0 } from '@auth0/auth0-react'
import { mustAskForEmail } from '@/db/accountRepo'
import { createAuth0Cache, isReturnFromAuth0 } from './auth0Cache'
import type { SyncConfig } from './authConfig'
import type { AuthValue } from './authContext'
import { followAccount } from './followAccount'
import { readToken } from './webSession'

/**
 * Lives inside {@link Auth0Provider} (so `useAuth0` works) but renders nothing —
 * it exists only to derive the app's {@link AuthValue} and report it upward.
 * `useAuth0()` returns a fresh object only when the auth state actually changes,
 * so the effect fires (and reports) exactly on those transitions.
 */
function AuthReporter({ onValue }: { onValue: (value: AuthValue) => void }) {
  const a0 = useAuth0()
  const [needsSignIn, setNeedsSignIn] = useState(false)

  const page = { isLoading: a0.isLoading, userId: a0.user?.sub ?? null }
  const shownNow = useRef(page)
  shownNow.current = page
  const follower = useRef<ReturnType<typeof followAccount> | null>(null)
  useEffect(() => {
    follower.current = followAccount(() => shownNow.current)
    return () => follower.current?.stop()
  }, [])
  useEffect(() => follower.current?.check(), [page.isLoading, page.userId])

  useEffect(() => {
    onValue({
      isConfigured: true,
      isLoading: a0.isLoading,
      isAuthenticated: a0.isAuthenticated,
      userId: a0.user?.sub ?? null,
      email: a0.user?.email ?? null,
      login: () =>
        void (async () => {
          // Auth0 may still hold a browser session for whoever signed out here.
          if (await mustAskForEmail()) {
            await a0.loginWithRedirect({ authorizationParams: { prompt: 'login' } })
          } else if (needsSignIn) {
            await a0.loginWithRedirect({ authorizationParams: { login_hint: a0.user?.email } })
          } else {
            await a0.loginWithRedirect()
          }
        })().catch((err) => console.error('Could not open the sign-in page', err)),
      // Auth0's sign-out page can't load offline, and the browser would leave the
      // app for an error. This device's sign-out doesn't depend on it.
      logout: () =>
        navigator.onLine
          ? a0.logout({ logoutParams: { returnTo: window.location.origin } })
          : a0.logout({ openUrl: false }),
      endSession: () => a0.logout({ openUrl: false }),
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
  const [cache] = useState(() => createAuth0Cache(isReturnFromAuth0(window.location.search)))
  return (
    <Auth0Provider
      domain={config.domain}
      clientId={config.clientId}
      authorizationParams={{
        redirect_uri: window.location.origin,
        audience: config.audience,
      }}
      cache={cache}
      useRefreshTokens
    >
      <AuthReporter onValue={onValue} />
    </Auth0Provider>
  )
}
