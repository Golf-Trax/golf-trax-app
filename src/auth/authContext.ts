/**
 * Auth context + hook, split from the provider component so the provider file
 * exports only components (fast-refresh friendly). See {@link AuthProvider}.
 */
import { createContext, useContext } from 'react'

export interface AuthValue {
  /** Whether account sync is configured in this build. */
  isConfigured: boolean
  /** Auth0 still resolving the session on load. */
  isLoading: boolean
  isAuthenticated: boolean
  /** Stable account id (the JWT `sub`), or null when signed out/unconfigured. */
  userId: string | null
  email: string | null
  login: () => void
  /** Resolves once this device has let go of the sign-in. May then leave the page. */
  logout: () => Promise<void>
  /**
   * Forget the sign-in on this device without leaving the page, for an account
   * that no longer exists. Unlike {@link logout} it clears no rounds and (in a
   * browser) never navigates, so it is safe in the middle of a round.
   */
  endSession: () => Promise<void>
  /**
   * The saved sign-in has expired or been revoked, and only signing in again
   * will resume sync. The user stays signed in until they choose: their rounds
   * may hold edits the server never received.
   */
  needsSignIn: boolean
  /** A bearer access token, or null if one can't be obtained (offline/expired). */
  getToken: () => Promise<string | null>
}

/** Inert value used when sync is unconfigured (the local-only MVP default). */
export const INERT: AuthValue = {
  isConfigured: false,
  isLoading: false,
  isAuthenticated: false,
  userId: null,
  email: null,
  login: () => {},
  logout: async () => {},
  endSession: async () => {},
  needsSignIn: false,
  getToken: async () => null,
}

export const AuthContext = createContext<AuthValue>(INERT)

/** Uniform auth state for the app, regardless of whether sync is configured. */
export function useAuth(): AuthValue {
  return useContext(AuthContext)
}
