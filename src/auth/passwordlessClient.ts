/**
 * Sign-in by emailed code, for the store apps only (the browser uses the Auth0
 * SDK's redirect, `./Auth0Root`). Talks to Auth0 directly over the native HTTP
 * stack:
 *
 *   1. POST /passwordless/start    → Auth0 emails a short code
 *   2. POST /oauth/token (otp)     → exchange email + code for tokens
 *   3. POST /oauth/token (refresh) → renew silently while signed in
 *   4. POST /oauth/revoke          → on sign-out
 *
 * There is no client secret. Nothing here is trusted by the server, which
 * verifies the access token on every request (api/src/auth.js).
 *
 * Refresh tokens rotate: each works once, and presenting a used one makes Auth0
 * revoke them all. So only one refresh is ever in progress, and its result is
 * stored before anyone sees it.
 */
import { nativeFetch } from '@/native/http'
import type { SyncConfig } from './authConfig'

export interface Session {
  accessToken: string
  refreshToken: string | null
  /** Epoch ms. */
  expiresAt: number
  /** The `sub` claim: what the server keys this account's data on. */
  userId: string
  email: string | null
  /** Auth0 rejected the refresh token. Kept, so the user's rounds stay put. */
  needsSignIn?: boolean
}

/** An error whose message is fit to show the user. */
export class SignInError extends Error {}

const STORAGE_KEY = 'golftrax.auth.session'
const SCOPE = 'openid profile email offline_access'
const OTP_GRANT = 'http://auth0.com/oauth/grant-type/passwordless/otp'
/** Renew early, so a token can't expire on its way to the server. */
const EXPIRY_SKEW_MS = 60_000

const UNREACHABLE = 'Couldn’t reach the sign-in service. Check your connection and try again.'
const UNAVAILABLE = 'Sign-in isn’t working right now. Please try again later.'
const TOO_MANY = 'Too many attempts. Wait a few minutes, then try again.'

interface TokenResponse {
  access_token: string
  id_token?: string
  refresh_token?: string
  expires_in: number
}

/** Read a JWT's claims without verifying them; `{}` if it isn't one. */
export function decodeJwt(token: string): Record<string, unknown> {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const bytes = Uint8Array.from(atob(part), (c) => c.charCodeAt(0))
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
  } catch {
    return {}
  }
}

function load(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Session | null
    return typeof s?.accessToken === 'string' &&
      typeof s.expiresAt === 'number' &&
      typeof s.userId === 'string'
      ? s
      : null
  } catch {
    return null
  }
}

function store(session: Session | null): void {
  try {
    if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Unsaved, it lasts until the app closes.
  }
}

function isTokenResponse(body: unknown): body is TokenResponse {
  const t = body as Partial<TokenResponse> | null
  return typeof t?.access_token === 'string' && typeof t.expires_in === 'number'
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    return (await res.json()) as Record<string, unknown> | null
  } catch {
    return null
  }
}

export type PasswordlessClient = ReturnType<typeof createPasswordlessClient>

export function createPasswordlessClient(
  config: SyncConfig,
  /**
   * Signing back in with the same email reached a different account, which means
   * the old one was deleted from another device. Settles what it left here.
   */
  onAccountReplaced: (previousUserId: string) => Promise<unknown>,
) {
  let session = load()
  let refreshing: Promise<string | null> | null = null
  const listeners = new Set<() => void>()

  function setSession(next: Session | null): void {
    session = next
    store(next)
    listeners.forEach((fn) => fn())
  }

  function post(path: string, body: Record<string, unknown>): Promise<Response> {
    return nativeFetch(`https://${config.domain}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: config.clientId, ...body }),
    })
  }

  async function postForUser(path: string, body: Record<string, unknown>): Promise<Response> {
    try {
      return await post(path, body)
    } catch {
      throw new SignInError(UNREACHABLE)
    }
  }

  /** Best effort: offline, the token simply lives out its time at Auth0. */
  function revoke(token: string | null | undefined): void {
    if (token) post('/oauth/revoke', { token }).catch(() => {})
  }

  async function refresh(from: Session): Promise<string | null> {
    let res: Response
    try {
      res = await post('/oauth/token', {
        grant_type: 'refresh_token',
        refresh_token: from.refreshToken,
      })
    } catch {
      return null // Offline: keep the session and try again later.
    }
    const body = await readJson(res)

    if (session !== from) {
      // Signed out (or in again) meanwhile: this answer must not bring the old
      // session back, and nobody will ever use the token it carries.
      if (isTokenResponse(body)) revoke(body.refresh_token)
      return null
    }
    if (res.ok && isTokenResponse(body)) {
      setSession({
        ...from,
        accessToken: body.access_token,
        refreshToken: body.refresh_token ?? from.refreshToken,
        expiresAt: Date.now() + body.expires_in * 1000,
      })
      return body.access_token
    }
    // Only Auth0 saying the token itself is dead is final. Rate limits, outages
    // and misconfiguration pass, and giving up on those would sign people out.
    if (body?.error === 'invalid_grant') {
      setSession({ ...from, accessToken: '', refreshToken: null, needsSignIn: true })
    }
    return null
  }

  return {
    getSession: () => session,

    subscribe(fn: () => void): () => void {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },

    /** A usable access token, or null (offline, or signed out). Never rejects. */
    async getToken(): Promise<string | null> {
      const current = session
      if (!current || current.needsSignIn) return null
      if (Date.now() < current.expiresAt - EXPIRY_SKEW_MS) return current.accessToken
      if (!current.refreshToken) {
        // `offline_access` wasn't granted, so nothing can renew this.
        setSession({ ...current, accessToken: '', needsSignIn: true })
        return null
      }
      if (!refreshing) {
        const attempt: Promise<string | null> = refresh(current).finally(() => {
          if (refreshing === attempt) refreshing = null
        })
        refreshing = attempt
      }
      return refreshing
    },

    /** Email a code. Rejects with {@link SignInError}. */
    async sendCode(email: string): Promise<void> {
      const res = await postForUser('/passwordless/start', {
        connection: 'email',
        email,
        send: 'code',
        authParams: { scope: SCOPE, audience: config.audience },
      })
      if (res.ok) return
      const error = (await readJson(res))?.error
      if (res.status === 429) throw new SignInError(TOO_MANY)
      throw new SignInError(
        error === 'bad.email'
          ? 'That doesn’t look like a working email address. Check it and try again.'
          : UNAVAILABLE,
      )
    },

    /** Exchange the code for a session. Rejects with {@link SignInError}. */
    async verifyCode(email: string, code: string): Promise<void> {
      const res = await postForUser('/oauth/token', {
        grant_type: OTP_GRANT,
        realm: 'email',
        username: email,
        otp: code,
        audience: config.audience,
        scope: SCOPE,
      })
      const body = await readJson(res)
      if (!res.ok) {
        if (res.status === 429 || body?.error === 'too_many_attempts') {
          throw new SignInError(TOO_MANY)
        }
        throw new SignInError(
          body?.error === 'invalid_grant'
            ? 'That code didn’t work. Check it, or send a new one.'
            : UNAVAILABLE,
        )
      }
      if (!isTokenResponse(body)) throw new SignInError(UNAVAILABLE)
      const claims = { ...decodeJwt(body.access_token), ...decodeJwt(body.id_token ?? '') }
      if (typeof claims.sub !== 'string') throw new SignInError(UNAVAILABLE)
      const next: Session = {
        accessToken: body.access_token,
        refreshToken: body.refresh_token ?? null,
        expiresAt: Date.now() + body.expires_in * 1000,
        userId: claims.sub,
        email: typeof claims.email === 'string' ? claims.email : email,
      }

      const previous = session
      if (previous && previous.userId !== next.userId) {
        // Someone else's account would inherit this one's rounds. Signing out
        // first is what settles those (PHASE2.md §11.5).
        if (previous.email?.toLowerCase() !== next.email?.toLowerCase()) {
          revoke(next.refreshToken)
          throw new SignInError(
            `This device is signed in as ${previous.email ?? 'someone else'}. Sign out first to use a different account.`,
          )
        }
        await onAccountReplaced(previous.userId)
      }
      setSession(next)
    },

    /** Sign out here and, if online, at Auth0. Takes effect immediately. */
    signOut(): void {
      const ended = session
      refreshing = null
      setSession(null)
      revoke(ended?.refreshToken)
    },
  }
}
