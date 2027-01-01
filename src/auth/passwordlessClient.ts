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
import { forgetSignIn, loadSession, renewSession, saveSession } from '@/db/accountRepo'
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

const SCOPE = 'openid profile email offline_access'
const OTP_GRANT = 'http://auth0.com/oauth/grant-type/passwordless/otp'
/** Renew early, so a token can't expire on its way to the server. */
const EXPIRY_SKEW_MS = 60_000

const UNREACHABLE = 'Couldn’t reach the sign-in service. Check your connection and try again.'
const UNAVAILABLE = 'Sign-in isn’t working right now. Please try again later.'
const NOT_SAVED = 'Couldn’t save your sign-in on this device. Please try again.'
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

async function load(): Promise<Session | null> {
  try {
    const s = JSON.parse((await loadSession()) ?? 'null') as Session | null
    return typeof s?.accessToken === 'string' &&
      typeof s.expiresAt === 'number' &&
      typeof s.userId === 'string'
      ? s
      : null
  } catch {
    return null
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
  let session: Session | null | undefined
  let refreshing: Promise<string | null> | null = null
  const listeners = new Set<() => void>()

  /** Show `next`. Always after it is on disk, so what is shown survives a crash. */
  function publish(next: Session | null): void {
    session = next
    listeners.forEach((fn) => fn())
  }

  const loaded = load().then((saved) => {
    if (session === undefined) publish(saved)
  })

  /**
   * Save and show a changed version of `from`. Returns false, having done neither,
   * if that sign-in has ended meanwhile.
   */
  async function replace(from: Session, next: Session): Promise<boolean> {
    if (session !== from) return false
    // If it can't be saved, the new token is still the only one that works.
    const held = await renewSession(from.userId, JSON.stringify(next)).catch(() => true)
    if (!held || session !== from) return false
    publish(next)
    return true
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

    if (res.ok && isTokenResponse(body)) {
      const renewed = await replace(from, {
        ...from,
        accessToken: body.access_token,
        refreshToken: body.refresh_token ?? from.refreshToken,
        expiresAt: Date.now() + body.expires_in * 1000,
      })
      if (renewed) return body.access_token
      // Signed out (or in again) meanwhile: this answer must not bring the old
      // session back, and nobody will ever use the token it carries.
      revoke(body.refresh_token)
      return null
    }
    // Only Auth0 saying the token itself is dead is final. Rate limits, outages
    // and misconfiguration pass, and giving up on those would sign people out.
    if (body?.error === 'invalid_grant') {
      await replace(from, { ...from, accessToken: '', refreshToken: null, needsSignIn: true })
    }
    return null
  }

  return {
    /** Undefined until the saved session has been read. */
    getSession: () => session,
    loaded,

    subscribe(fn: () => void): () => void {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },

    /** A usable access token, or null (offline, or signed out). Never rejects. */
    async getToken(): Promise<string | null> {
      await loaded
      const current = session
      if (!current || current.needsSignIn) return null
      if (Date.now() < current.expiresAt - EXPIRY_SKEW_MS) return current.accessToken
      if (!current.refreshToken) {
        // `offline_access` wasn't granted, so nothing can renew this.
        await replace(current, { ...current, accessToken: '', needsSignIn: true })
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

      await loaded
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
      try {
        await saveSession({ userId: next.userId, email: next.email }, JSON.stringify(next))
      } catch {
        revoke(next.refreshToken)
        throw new SignInError(NOT_SAVED)
      }
      publish(next)
    },

    /** Sign out here and, if online, at Auth0. Resolves once it is on disk. */
    async signOut(): Promise<void> {
      await loaded
      const ended = session
      if (ended) await forgetSignIn(ended.userId)
      refreshing = null
      publish(null)
      revoke(ended?.refreshToken)
    },
  }
}
