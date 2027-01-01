import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createShare } from '@/api/shareApi'
import type { ShareCardSnapshot } from '@/domain/shareCard'
import { apiFetch, nativeFetch } from './http'
import { isNative, nativePlatform } from './platform'

const request = vi.hoisted(() => vi.fn())
vi.mock('@capacitor/core', () => ({ CapacitorHttp: { request } }))

function asNative(platform = 'ios') {
  vi.stubGlobal('window', {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => platform },
  })
}

beforeEach(() => {
  request.mockReset()
})
afterEach(() => vi.unstubAllGlobals())

describe('platform', () => {
  it('is a browser without the injected object, or when it reports web', () => {
    expect(isNative()).toBe(false)
    vi.stubGlobal('window', {
      Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' },
    })
    expect(isNative()).toBe(false)
    expect(nativePlatform()).toBeNull()
  })

  it('names the store platform', () => {
    asNative('android')
    expect(nativePlatform()).toBe('android')
  })
})

describe('apiFetch', () => {
  it('passes a browser request through untouched', async () => {
    const res = new Response('{}')
    const fetchMock = vi.fn(async () => res)
    vi.stubGlobal('fetch', fetchMock)
    const init = { method: 'POST', body: 'x' }
    expect(await apiFetch('/api/share', init)).toBe(res)
    expect(fetchMock).toHaveBeenCalledWith('/api/share', init)
    expect(request).not.toHaveBeenCalled()
  })

  it('sends a store-app request to production with its headers as spelled', async () => {
    asNative()
    request.mockResolvedValue({
      status: 200,
      data: { rounds: [1] },
      headers: { 'content-type': 'application/json' },
      url: '',
    })
    const headers = { 'X-GolfTrax-Authorization': 'Bearer t' }
    const res = await apiFetch('/api/sync/push', { method: 'POST', body: '{"a":1}', headers })
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://golftrax.app/api/sync/push',
        method: 'POST',
        data: '{"a":1}',
        headers,
      }),
    )
    expect(res).toBeInstanceOf(Response)
    expect(res.ok).toBe(true)
    expect(await res.json()).toEqual({ rounds: [1] })
  })
})

describe('nativeFetch', () => {
  it('reports an HTTP error as a response, and no response as a rejection', async () => {
    request.mockResolvedValueOnce({ status: 502, data: { retryable: true }, headers: {}, url: '' })
    const res = await nativeFetch('https://x/')
    expect([res.ok, res.status]).toEqual([false, 502])
    request.mockRejectedValueOnce(new Error('offline'))
    await expect(nativeFetch('https://x/')).rejects.toBeInstanceOf(TypeError)
  })

  it('handles plain text, no body, and unusable header names', async () => {
    request.mockResolvedValueOnce({ status: 200, data: 'hi', headers: { 'bad name': 'x' }, url: '' })
    expect(await (await nativeFetch('https://x/')).text()).toBe('hi')
    request.mockResolvedValueOnce({ status: 204, data: '', headers: {}, url: '' })
    expect((await nativeFetch('https://x/')).status).toBe(204)
  })

  it('rejects as soon as it is aborted, before or during the request', async () => {
    request.mockReturnValue(new Promise(() => {}))
    const abort = new AbortController()
    const nameOfError = () =>
      nativeFetch('https://x/', { signal: abort.signal }).catch((e: Error) => e.name)
    const pending = nameOfError()
    await vi.waitFor(() => expect(request).toHaveBeenCalled())
    abort.abort()
    expect(await pending).toBe('AbortError')
    request.mockClear()
    expect(await nameOfError()).toBe('AbortError')
    expect(request).not.toHaveBeenCalled()
  })
})

describe('share links', () => {
  const created = {
    shareId: 'abc',
    url: 'https://pebble.azurestaticapps.net/r/abc',
    imageUrl: 'https://pebble.azurestaticapps.net/api/share/abc/image.png',
    revokeToken: 't',
  }
  const snapshot = {} as ShareCardSnapshot

  it('use the public site from a store app', async () => {
    asNative()
    request.mockResolvedValue({ status: 201, data: created, headers: {}, url: '' })
    expect(await createShare(snapshot)).toMatchObject({
      url: 'https://golftrax.app/r/abc',
      imageUrl: 'https://golftrax.app/api/share/abc/image.png',
    })
  })

  it('are left as the server gave them in a browser', async () => {
    vi.stubGlobal('fetch', async () => Response.json(created))
    expect(await createShare(snapshot)).toEqual(created)
  })
})
