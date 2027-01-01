/**
 * How the app reaches servers from each shell.
 *
 * In a browser the page and `/api` share an origin, so a relative `fetch` is all
 * there is to it. In the store apps the page's origin is `capacitor://localhost`
 * (iOS) or `https://localhost` (Android): relative paths would hit the bundled
 * files, and absolute ones would be cross-origin. Requests there go through the
 * native HTTP stack instead, which has no CORS, so neither our API nor Auth0
 * needs to allow those origins.
 */
import { isNative } from './platform'

/** Where the store apps find the API, and the origin of links they share. */
export const API_ORIGIN = (
  (import.meta.env.VITE_API_ORIGIN as string | undefined)?.trim() || 'https://golftrax.app'
).replace(/\/+$/, '')

/**
 * Azure Static Web Apps abandons an API request at 45 s, so nothing useful
 * arrives later. Both timeouts get the same value because iOS applies
 * `connectTimeout` to the whole request.
 */
const TIMEOUT_MS = 50_000

/** Statuses a `Response` refuses to carry a body for. */
const NULL_BODY = new Set([204, 205, 304])

/** An app path (`/api/…`, `/r/…`) as this shell has to address it. */
export function apiUrl(path: string): string {
  return isNative() ? `${API_ORIGIN}${path}` : path
}

/** `fetch` for the app's own API. `path` starts with `/api/`. */
export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return isNative() ? nativeFetch(apiUrl(path), init) : fetch(path, init)
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

/** Keeps the caller's header spelling; `Headers` would lowercase it. */
function plainHeaders(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {}
  if (headers instanceof Headers || Array.isArray(headers)) {
    return Object.fromEntries(new Headers(headers).entries())
  }
  return { ...headers }
}

/**
 * `fetch` over the native HTTP stack: same contract (a real `Response`; rejects
 * only when no response arrived, or on abort). Bodies must be strings. Store
 * apps only.
 *
 * Aborting stops the caller waiting; the native request itself can't be recalled.
 */
export async function nativeFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const { signal, body } = init
  if (body != null && typeof body !== 'string') {
    throw new TypeError('nativeFetch only sends string bodies')
  }
  if (signal?.aborted) throw abortError()

  const { CapacitorHttp } = await import('@capacitor/core')
  const request = CapacitorHttp.request({
    url,
    method: init.method ?? 'GET',
    headers: plainHeaders(init.headers),
    ...(body != null ? { data: body } : {}),
    responseType: 'text',
    connectTimeout: TIMEOUT_MS,
    readTimeout: TIMEOUT_MS,
  }).catch(() => {
    throw new TypeError('Network request failed')
  })

  const result = await untilAborted(request, signal)
  if (!(result.status >= 200 && result.status <= 599)) {
    throw new TypeError(`Network request failed (status ${result.status})`)
  }

  const headers = new Headers()
  for (const [name, value] of Object.entries(result.headers ?? {})) {
    try {
      headers.set(name, String(value))
    } catch {
      // Android lists the status line as a header with no usable name.
    }
  }
  // The plugin parses JSON bodies whatever responseType says; put them back.
  const data: unknown = result.data
  const text = typeof data === 'string' ? data : data === undefined ? '' : JSON.stringify(data)
  return new Response(NULL_BODY.has(result.status) ? null : text, {
    status: result.status,
    headers,
  })
}

/** Settles with `promise`, or rejects as soon as `signal` aborts. */
export function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    void promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
}
