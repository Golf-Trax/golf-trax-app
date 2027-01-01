'use strict'

const { app } = require('@azure/functions')
const { json } = require('../shared')
const { requireAuth } = require('../auth')
const { CosmosConfigError } = require('../cosmos')
const { accountStore } = require('../account-store')
const { deleteAccount } = require('../account-delete')
const { createIdentity, IdentityError } = require('../auth0-mgmt')

/**
 * DELETE /api/account — delete the signed-in user's synced rounds, profile and
 * sign-in. Deliberately NOT behind the account gate: it must keep working while
 * the deletion marker exists, because calling it again is how a partly failed
 * deletion is finished.
 *
 *   200 { deleted: { rounds, profile: true, identity: true } }
 *   200 the same plus alreadyDeleted: true   finished earlier, e.g. the reply was lost
 *   502 { error, retryable: true }   a step failed; call again
 *   503 { error }                    not set up on the server; nothing deleted
 *
 * `rounds` counts what THIS call removed, so after a retry it is the remainder.
 *
 * Public share cards are anonymous and can't be found from an account; the
 * client revokes them with the tokens it holds.
 */

const NOT_CONFIGURED = {
  error: 'Account deletion is not set up on the server. Nothing was deleted.',
}

const handler = requireAuth(async (_request, context, { userId, claims }) => {
  try {
    const identity = createIdentity(process.env)
    return json(
      200,
      await deleteAccount({ userId, iat: claims.iat, store: accountStore, identity }),
    )
  } catch (err) {
    // Both are raised before this request's first write; `started` says whether
    // an earlier request had got further.
    const misconfigured =
      err instanceof CosmosConfigError || (err instanceof IdentityError && err.misconfigured)
    if (misconfigured && !err.started) {
      context.error(`Account deletion is misconfigured: ${err.message}`)
      return json(503, NOT_CONFIGURED)
    }
    // Storage errors can carry document links, so log only their code.
    const reason = err instanceof IdentityError ? err.message : `storage error ${err && err.code}`
    context.error(`Account deletion incomplete: ${reason}`)
    return json(502, {
      error: 'Your account could not be fully deleted. Try again to finish.',
      retryable: true,
    })
  }
})

app.http('account-delete', {
  methods: ['DELETE'],
  authLevel: 'anonymous', // JWT enforced by requireAuth (PHASE2.md §1.4)
  route: 'account',
  handler,
})
