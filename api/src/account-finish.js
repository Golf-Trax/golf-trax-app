'use strict'

/**
 * Finish deletions that failed part way and were never retried.
 *
 * An unfinished deletion's marker has no expiry, because while the identity may
 * still exist, letting it lapse would let an old device upload the data again.
 * If the person never retries (or can't: once the identity is gone they cannot
 * get another token), something else must finish the job, or their id would be
 * kept for ever. Managed Functions have no timers, so this rides on ordinary
 * sync traffic: at most once an hour per process.
 */

const { accountStore } = require('./account-store')
const { finishAbandoned } = require('./account-delete')
const { createIdentity } = require('./auth0-mgmt')

const INTERVAL_MS = 3_600_000

let lastRun = -Infinity

/** Never throws: it must not fail the request that happened to trigger it. */
async function finishAbandonedDeletions(context) {
  const now = Date.now()
  if (now - lastRun < INTERVAL_MS) return
  lastRun = now
  const report = (err) =>
    context.error(
      `Account deletion still unfinished: ${err.name === 'IdentityError' ? err.message : `storage error ${err.code}`}`,
    )
  try {
    await finishAbandoned({ store: accountStore, identity: createIdentity(process.env), report })
  } catch (err) {
    report(err)
  }
}

module.exports = { finishAbandonedDeletions }
