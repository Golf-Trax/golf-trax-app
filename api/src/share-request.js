'use strict'

/**
 * Request helpers for the public share endpoints.
 *
 * A managed function behind Static Web Apps does NOT see the request the way
 * the visitor made it. Verified against a live preview environment:
 *
 *   request.url          https://<guid>.azurewebsites.net/api/share-probe?diag=1
 *   x-ms-original-url    https://<site>.azurestaticapps.net/r/abc123XYZ?diag=1
 *   x-forwarded-for      204.111.129.146:35411, 40.70.146.140:23559
 *
 * Three consequences, each of which would be a bug if assumed away:
 *  - `request.url` is the INTERNAL hostname. Building a share link from it
 *    would hand out azurewebsites.net URLs nobody can meaningfully share.
 *  - After a `/r/*` rewrite the routed path is gone; the share id survives only
 *    in `x-ms-original-url`, which is a full absolute URL, not a bare path.
 *  - `x-forwarded-for` carries MULTIPLE hops and each one has a :port suffix,
 *    so naive parsing yields "1.2.3.4:35411" and every request looks unique —
 *    which would silently defeat rate limiting.
 */

/** The URL the visitor actually requested, or null when not behind a rewrite. */
function originalUrl(request) {
  const raw = request.headers.get('x-ms-original-url')
  if (!raw) return null
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

/**
 * Public origin to build share links against.
 *
 * Prefers the original URL, then the forwarded host, and finally an explicit
 * app setting. `request.url` is deliberately never used — see the header.
 */
function publicOrigin(request) {
  const original = originalUrl(request)
  if (original) return original.origin

  const host = request.headers.get('x-forwarded-host')
  if (host) return `https://${host}`

  const configured = process.env.PUBLIC_ORIGIN
  if (configured) return configured.replace(/\/+$/, '')

  return 'https://golftrax.app'
}

/**
 * The share id from a `/r/{shareId}` request, or null.
 *
 * Reads the rewritten-away path out of `x-ms-original-url`, falling back to the
 * request's own path for local dev where nothing rewrites.
 */
function shareIdFromPath(request) {
  const original = originalUrl(request)
  let pathname
  try {
    pathname = (original || new URL(request.url)).pathname
  } catch {
    return null
  }
  const match = /^\/(?:r|api\/r)\/([A-Za-z0-9_-]+)\/?$/.exec(pathname)
  return match ? match[1] : null
}

/** Hops the platform was observed to add: the visitor, then its own front end. */
const PLATFORM_HOPS = 2
const warned = new Set()

function forwardedHops(request) {
  return (request.headers.get('x-forwarded-for') || '')
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean)
}

/** Say once per process, for short and for long chains, that the platform looks different. */
function noteHops(count, context) {
  if (count === PLATFORM_HOPS) return
  const kind = count < PLATFORM_HOPS ? 'short' : 'long'
  if (warned.has(kind)) return
  warned.add(kind)
  // The count only: the addresses are personal data.
  context.warn(
    `Unexpected x-forwarded-for hop count ${count} (expected ${PLATFORM_HOPS}); ` +
      (kind === 'short'
        ? 'callers are not being limited individually'
        : 'either a caller sent its own or the platform chain changed'),
  )
}

/**
 * Best-effort client IP for rate limiting, as recorded by the platform rather
 * than claimed by the caller, or null when that can't be told.
 *
 * The FIRST `x-forwarded-for` hop can be set to anything by the caller. Proxies
 * append, and Static Web Apps was observed to add two hops (visitor, then its
 * own front end), so the second from the end is the visitor whatever was sent
 * ahead of it. Ports are stripped, without which every request from one client
 * counts separately.
 *
 * With a single hop there is no telling a platform record from a header the
 * caller typed, so it is not used: null means "not limited per caller". One
 * shared bucket would instead lock every golfer out together if the platform
 * chain ever changed, and the course-search global budget in course-lookup.js
 * holds either way.
 */
function proxyClientIp(request, context = console) {
  const hops = forwardedHops(request)
  noteHops(hops.length, context)
  if (hops.length < PLATFORM_HOPS) return null
  return hopAddress(hops[hops.length - PLATFORM_HOPS])
}

/**
 * As {@link proxyClientIp}, but for share creation, which has no global budget
 * behind it: a lone hop or the platform's client-IP header is better than no
 * limit at all.
 */
function clientIp(request, context) {
  return (
    proxyClientIp(request, context) ??
    hopAddress(forwardedHops(request)[0] ?? '') ??
    hopAddress((request.headers.get('x-ms-forwarded-client-ip') || '').split(',')[0])
  )
}

/** One forwarded hop with its port removed, or null. */
function hopAddress(hop) {
  const first = hop.trim()
  if (!first) return null

  // "[::1]:1234" → "::1"
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(first)
  if (bracketed) return bracketed[1]

  // "1.2.3.4:35411" → "1.2.3.4"; a bare IPv6 has more than one colon, leave it.
  const colons = (first.match(/:/g) || []).length
  if (colons === 1) return first.slice(0, first.lastIndexOf(':'))
  return first
}

module.exports = { originalUrl, publicOrigin, shareIdFromPath, clientIp, proxyClientIp }
