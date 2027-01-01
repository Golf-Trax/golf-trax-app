'use strict'

/**
 * The one Auth0 Management API operation the backend performs: deleting a user
 * as the last step of in-app account deletion.
 *
 * This is the only Auth0-specific code on the server. Token *verification*
 * (`auth.js`) stays issuer-agnostic (PHASE2.md §1.4); swapping issuer means
 * replacing this file's `connect()` / `deleteUser()` and nothing else.
 *
 * AUTH0_MGMT_DOMAIN is separate from AUTH0_DOMAIN because the live AUTH0_DOMAIN
 * is a custom domain, while the Management API's audience is always the
 * tenant's own `https://<tenant>.auth0.com/api/v2/`. Token request, audience
 * and API call all use this one domain, since a token only works on the domain
 * that issued it.
 *
 * Errors carry a step and an HTTP status only: never a secret, a token, a
 * response body, or the request URL (which contains the user id).
 */

const REQUIRED_SCOPE = 'delete:users'
const TIMEOUT_MS = 10_000

/** `misconfigured` means a person must fix the settings; otherwise a retry may work. */
class IdentityError extends Error {
  constructor(message, { misconfigured = false } = {}) {
    super(message)
    this.name = 'IdentityError'
    this.misconfigured = misconfigured
  }
}

/** Read the settings. Returns `{ config }`, or `{ missing: [names] }` if any is unusable. */
function readMgmtConfig(env) {
  const value = (name) => (env[name] || '').trim()
  const domain = value('AUTH0_MGMT_DOMAIN')
    .replace(/^https:\/\//i, '')
    .replace(/\/+$/, '')
  const clientId = value('AUTH0_MGMT_CLIENT_ID')
  const clientSecret = value('AUTH0_MGMT_CLIENT_SECRET')

  const missing = []
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(domain)) missing.push('AUTH0_MGMT_DOMAIN')
  if (!clientId) missing.push('AUTH0_MGMT_CLIENT_ID')
  if (!clientSecret) missing.push('AUTH0_MGMT_CLIENT_SECRET')
  return missing.length > 0 ? { missing } : { config: { domain, clientId, clientSecret } }
}

function createIdentityClient({ domain, clientId, clientSecret }, fetchImpl = fetch) {
  const audience = `https://${domain}/api/v2/`

  async function request(what, url, init) {
    try {
      return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch {
      // The original error is dropped on purpose: it may embed the URL.
      throw new IdentityError(`${what}: no response`)
    }
  }

  return {
    /**
     * Get a Management API token. Called before anything is deleted, so wrong
     * credentials or a missing permission cost the user nothing.
     */
    async connect() {
      const res = await request('Auth0 token request', `https://${domain}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'client_credentials',
          client_id: clientId,
          client_secret: clientSecret,
          audience,
        }),
      })
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500
        throw new IdentityError(`Auth0 token request: HTTP ${res.status}`, {
          misconfigured: !retryable,
        })
      }
      const body = await res.json().catch(() => null)
      if (!body || typeof body.access_token !== 'string') {
        throw new IdentityError('Auth0 token request: unreadable response')
      }
      if (typeof body.scope === 'string' && !body.scope.split(' ').includes(REQUIRED_SCOPE)) {
        throw new IdentityError(`Auth0 token lacks the ${REQUIRED_SCOPE} permission`, {
          misconfigured: true,
        })
      }
      return body.access_token
    },

    /** Delete the user. Already gone counts as done. */
    async deleteUser(token, userId) {
      const res = await request(
        'Auth0 user deletion',
        `${audience}users/${encodeURIComponent(userId)}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
      )
      if (res.ok || res.status === 404) return
      throw new IdentityError(`Auth0 user deletion: HTTP ${res.status}`)
    },
  }
}

/** From app settings. If any is missing, `connect()` fails as misconfigured. */
function createIdentity(env) {
  const { config, missing } = readMgmtConfig(env)
  if (config) return createIdentityClient(config)
  return {
    async connect() {
      throw new IdentityError(`missing or invalid app settings: ${missing.join(', ')}`, {
        misconfigured: true,
      })
    },
  }
}

module.exports = { createIdentity, IdentityError }
