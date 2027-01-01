import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nativeFetch } from '@/native/http'
import { readConfig } from './authConfig'
import { createPasswordlessClient, decodeJwt } from './passwordlessClient'

vi.mock('@/native/http', () => ({ nativeFetch: vi.fn() }))
const http = vi.mocked(nativeFetch)

const CONFIG = { domain: 'auth.test', clientId: 'native-id', audience: 'https://api.test' }
const KEY = 'golftrax.auth.session'
const replaced = vi.fn(async () => {})
let saved: Map<string, string>

function jwt(claims: Record<string, unknown>): string {
  return `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
}

function tokens(n: string, sub = 'email|1', email = 'pat@test.com') {
  return {
    access_token: `access-${n}`,
    refresh_token: `refresh-${n}`,
    id_token: jwt({ sub, email }),
    expires_in: 3600,
  }
}

function saveSession(over: Record<string, unknown> = {}) {
  saved.set(
    KEY,
    JSON.stringify({
      accessToken: 'access-old',
      refreshToken: 'refresh-old',
      expiresAt: Date.now() - 1,
      userId: 'email|1',
      email: 'pat@test.com',
      ...over,
    }),
  )
}

const reply = (body: unknown, status = 200) => Response.json(body, { status })
const bodyOf = (call: number) => JSON.parse(String(http.mock.calls[call][1]?.body))
const pathOf = (call: number) => new URL(String(http.mock.calls[call][0])).pathname
const stored = () => JSON.parse(saved.get(KEY) ?? 'null')
const make = () => createPasswordlessClient(CONFIG, replaced)

beforeEach(() => {
  saved = new Map()
  http.mockReset()
  replaced.mockClear()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
    removeItem: (k: string) => void saved.delete(k),
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('configuration', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_AUTH0_DOMAIN', 'd')
    vi.stubEnv('VITE_AUTH0_CLIENT_ID', 'web-id')
    vi.stubEnv('VITE_AUTH0_AUDIENCE', 'a')
    vi.stubEnv('VITE_AUTH0_NATIVE_CLIENT_ID', '')
  })
  const asNative = () =>
    vi.stubGlobal('window', { Capacitor: { isNativePlatform: () => true } })

  it('uses the web client id in a browser', () => {
    vi.stubEnv('VITE_AUTH0_NATIVE_CLIENT_ID', 'native-id')
    expect(readConfig()?.clientId).toBe('web-id')
  })
  it('uses the native client id in a store app, and is off without one', () => {
    asNative()
    expect(readConfig()).toBeNull()
    vi.stubEnv('VITE_AUTH0_NATIVE_CLIENT_ID', 'native-id')
    expect(readConfig()?.clientId).toBe('native-id')
  })
})

describe('signing in', () => {
  it('sends a code, then exchanges it for a saved session', async () => {
    const client = make()
    http.mockResolvedValueOnce(reply({}))
    await client.sendCode('pat@test.com')
    expect(pathOf(0)).toBe('/passwordless/start')
    expect(bodyOf(0)).toMatchObject({ client_id: 'native-id', connection: 'email', send: 'code' })

    http.mockResolvedValueOnce(reply(tokens('1')))
    await client.verifyCode('pat@test.com', '123456')
    expect(bodyOf(1)).toMatchObject({
      grant_type: 'http://auth0.com/oauth/grant-type/passwordless/otp',
      realm: 'email',
      otp: '123456',
      audience: 'https://api.test',
    })
    expect(bodyOf(1).scope).toContain('offline_access')
    expect(client.getSession()).toMatchObject({ userId: 'email|1', email: 'pat@test.com' })
    expect(await client.getToken()).toBe('access-1')
    expect(make().getSession()?.userId).toBe('email|1')
  })

  it.each([
    ['a wrong code', { error: 'invalid_grant' }, 403, /didn’t work/],
    ['too many tries', { error: 'too_many_attempts' }, 403, /Too many/],
    ['a rate limit', {}, 429, /Too many/],
    ['a grant left off in Auth0', { error: 'unauthorized_client' }, 403, /isn’t working/],
    ['a reply that is not tokens', {}, 200, /isn’t working/],
  ])('explains %s', async (_name, body, status, message) => {
    http.mockResolvedValueOnce(reply(body, status))
    await expect(make().verifyCode('a@b.c', '1')).rejects.toThrow(message)
    expect(stored()).toBeNull()
  })

  it('explains being offline', async () => {
    http.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(make().sendCode('a@b.c')).rejects.toThrow(/Check your connection/)
  })

  it('refuses to switch accounts without signing out first', async () => {
    saveSession({ needsSignIn: true })
    const client = make()
    http.mockResolvedValueOnce(reply(tokens('2', 'email|2', 'sam@test.com')))
    http.mockResolvedValueOnce(reply({}))
    await expect(client.verifyCode('sam@test.com', '1')).rejects.toThrow(/Sign out first/)
    expect(client.getSession()?.userId).toBe('email|1')
    expect(replaced).not.toHaveBeenCalled()
    expect(pathOf(1)).toBe('/oauth/revoke')
  })

  it('settles the old account when the same email now has a new one', async () => {
    saveSession({ needsSignIn: true })
    const client = make()
    http.mockResolvedValueOnce(reply(tokens('2', 'email|new')))
    await client.verifyCode('pat@test.com', '1')
    expect(replaced).toHaveBeenCalledOnce()
    expect(replaced).toHaveBeenCalledWith('email|1')
    expect(client.getSession()?.userId).toBe('email|new')
  })
})

describe('renewing', () => {
  it('sends one request for any number of callers, and keeps the new token', async () => {
    saveSession()
    const client = make()
    http.mockImplementation(async () => reply(tokens('1')))
    expect(await Promise.all([client.getToken(), client.getToken(), client.getToken()])).toEqual([
      'access-1',
      'access-1',
      'access-1',
    ])
    expect(http).toHaveBeenCalledOnce()
    expect(bodyOf(0)).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh-old' })
    expect(stored().refreshToken).toBe('refresh-1')
  })

  it.each([
    ['offline', () => Promise.reject(new TypeError('x'))],
    ['rate limited', () => Promise.resolve(reply({ error: 'too_many_requests' }, 429))],
    ['Auth0 is down', () => Promise.resolve(reply({}, 503))],
    ['a portal answers', () => Promise.resolve(new Response('<html>', { status: 200 }))],
    ['blocked by a 403 page', () => Promise.resolve(new Response('no', { status: 403 }))],
  ])('keeps the session when %s, and tries again', async (_name, answer) => {
    saveSession()
    const client = make()
    const before = client.getSession()
    http.mockImplementationOnce(answer)
    expect(await client.getToken()).toBeNull()
    expect(client.getSession()).toBe(before)
    http.mockResolvedValueOnce(reply(tokens('1')))
    expect(await client.getToken()).toBe('access-1')
  })

  it('asks for a new sign-in, without signing out, once the token is dead', async () => {
    saveSession()
    const client = make()
    http.mockResolvedValueOnce(reply({ error: 'invalid_grant' }, 403))
    expect(await client.getToken()).toBeNull()
    expect(client.getSession()).toMatchObject({ userId: 'email|1', needsSignIn: true })
    await client.getToken()
    expect(http).toHaveBeenCalledOnce()
  })

  it('cannot undo a sign-out, and revokes the token that arrived late', async () => {
    saveSession()
    const client = make()
    let answer!: (r: Response) => void
    http.mockReturnValueOnce(new Promise((r) => (answer = r)))
    http.mockImplementation(async () => reply({}))
    const pending = client.getToken()
    client.signOut()
    answer(reply(tokens('1')))
    expect(await pending).toBeNull()
    expect(client.getSession()).toBeNull()
    expect(saved.has(KEY)).toBe(false)
    expect([bodyOf(1).token, bodyOf(2).token]).toEqual(['refresh-old', 'refresh-1'])
  })
})

describe('decodeJwt', () => {
  it('reads non-ASCII claims and survives junk', () => {
    expect(decodeJwt(jwt({ email: 'josé@test.com' })).email).toBe('josé@test.com')
    expect(decodeJwt('junk')).toEqual({})
  })
})
