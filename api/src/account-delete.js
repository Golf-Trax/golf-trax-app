'use strict'

/**
 * Account deletion: the decisions, with storage and the identity provider
 * injected so every failure and interleaving is testable without either.
 *
 * ## The marker
 *
 * `pending` from the first step until the identity is deleted, with no expiry:
 * until then any signed-in device can refresh its way to new tokens forever, so
 * a marker that lapsed would let the data come back. It doesn't linger either:
 * `finishAbandoned` completes deletions nobody retried.
 * `complete` after that, with `completedAt` (epoch seconds). Tokens issued
 * later than that are let through: the old identity's refresh tokens died with
 * it, so they can only belong to someone who signed up again and was given the
 * same user id. It expires once the last old access token must have expired:
 * Auth0 caps an API access token at 30 days; one day is added for clock skew.
 *
 * A pending marker is never rewritten, only replaced by `complete` with its
 * etag, so its etag identifies one deletion. That stops a slow duplicate
 * request from completing, or dating, a deletion that is not its own.
 *
 * ## Old data and new data under one user id
 *
 * Every stored round and profile carries `tokenIat`, the issue time of the
 * token that wrote it. Once a deletion is complete, a sweep removes only what
 * an old token wrote (`tokenIat` absent or not later than `completedAt`), so
 * an old device's request cannot remove a returning user's rounds.
 *
 * ## The races
 *
 *   deletion:  write marker  →  sweep rounds
 *   push:      check marker  →  write rounds  →  check marker AGAIN
 *
 * The marker shares the rounds' container and partition, so all these writes
 * have one order, and session-consistent reads (`account-store.js`) respect it.
 * A round written before the marker is seen by the sweep; one written after is
 * seen by its own push's second check, which sweeps.
 *
 * A sweep lists a page, THEN reads the marker, and only deletes if the marker
 * is still the one it listed for. A returning user's round is always written
 * after `complete`, so a sweep that can see the round can see that too. Each
 * delete names the listed etag, so a document replaced meanwhile survives.
 *
 * What is left: a push's process dying between its write and its second check.
 * So the deletion sweeps again after the identity is gone, and every request
 * that finds a marker sweeps first. That last sweep comes after the marker is
 * `complete`: if it fails, the marker already has its expiry, and what it would
 * have removed was written by an old token, so any later sweep still finds it.
 */

/** Reserved in the `rounds` container; push refuses a round with this id. */
const MARKER_ID = 'account-deletion-marker'
const MARKER_TYPE = 'account-deletion'
const COMPLETE_MARKER_TTL_SECONDS = 31 * 86_400
const NEVER_EXPIRE = -1

const SWEEP_PAGE = 100
const SWEEP_CONCURRENCY = 10
/** Consecutive rounds of work without a deletion before giving up (retryable). */
const MAX_STALLED = 5

/** How long a deletion must sit unfinished before someone else's request finishes it. */
const ABANDONED_AFTER_SECONDS = 15 * 60
/** Time one request may spend on that before leaving the rest for later. */
const FINISH_BUDGET_MS = 10_000

function pendingMarker(userId) {
  return { id: MARKER_ID, userId, type: MARKER_TYPE, state: 'pending', ttl: NEVER_EXPIRE }
}

function completeMarker(userId, nowMs) {
  return {
    id: MARKER_ID,
    userId,
    type: MARKER_TYPE,
    state: 'complete',
    // Rounded up: a tie must count as old.
    completedAt: Math.ceil(nowMs / 1000),
    ttl: COMPLETE_MARKER_TTL_SECONDS,
  }
}

/** `type` can't be forged through push: its allowlist has no such field. */
function isMarker(doc) {
  return !!doc && doc.id === MARKER_ID && doc.type === MARKER_TYPE
}

/** When the deletion completed, or null if it has not (or there is none). */
function completedAt(marker) {
  return isMarker(marker) && marker.state === 'complete' && Number.isFinite(marker.completedAt)
    ? marker.completedAt
    : null
}

/** Was this token, or the token that wrote this document, issued after the deletion? */
function isAfterDeletion(iat, marker) {
  const at = completedAt(marker)
  return at !== null && Number.isFinite(iat) && iat > at
}

/** Must a request with this token be refused, given the marker (if any)? */
function isRefused(iat, marker) {
  return isMarker(marker) && !isAfterDeletion(iat, marker)
}

/**
 * Delete what the current marker condemns: everything while the deletion is
 * pending, only old-token data once complete, nothing without a marker.
 * Returns how many rounds this call removed.
 */
async function sweep(store, userId) {
  let removed = 0
  let stalled = 0
  let marker = await store.readMarker(userId)
  const stillCurrent = async () => {
    const latest = await store.readMarker(userId)
    const same = isMarker(latest) && latest._etag === marker._etag
    marker = latest
    return same
  }
  while (isMarker(marker)) {
    if (stalled++ >= MAX_STALLED) throw new Error('Account sweep is not making progress')

    // Always the first page again, not a continuation: the set is shrinking.
    const page = await store.listRounds(userId, SWEEP_PAGE, completedAt(marker))
    const profile = page.length === 0 ? await store.readProfile(userId) : null
    if (!(await stillCurrent())) continue

    if (page.length === 0) {
      if (profile && !isAfterDeletion(profile.tokenIat, marker)) await store.deleteProfile(profile)
      return removed
    }
    for (let i = 0; i < page.length; i += SWEEP_CONCURRENCY) {
      const outcomes = await Promise.all(
        page.slice(i, i + SWEEP_CONCURRENCY).map((doc) => store.deleteRound(userId, doc)),
      )
      const count = outcomes.filter(Boolean).length
      removed += count
      if (count > 0) stalled = 0
    }
  }
  return removed
}

/**
 * Make sure a pending marker exists and return it, or return null if this
 * token's account turns out to be deleted already.
 */
async function beginDeletion(store, userId, iat) {
  for (let attempt = 0; attempt < MAX_STALLED; attempt++) {
    const marker = await store.readMarker(userId)
    if (isMarker(marker) && marker.state === 'pending') return marker
    if (completedAt(marker) !== null && isRefused(iat, marker)) return null
    // A lost race is fine: the next read says who won.
    await store.writeMarker(pendingMarker(userId), marker && marker._etag)
  }
  throw new Error('Could not record the deletion')
}

/**
 * Carry out the deletion `marker` (pending) stands for. Returns the number of
 * rounds removed. Stops short if a duplicate request finished it meanwhile:
 * from then on the identity may belong to the person's new account.
 */
async function finishDeletion({ marker, token, store, identity, now }) {
  const { userId } = marker
  const rounds = await sweep(store, userId)
  const current = await store.readMarker(userId)
  if (!current || current._etag !== marker._etag) return rounds

  await identity.deleteUser(token, userId)
  // Straight away: from here nobody can get a new token to retry with.
  await store.writeMarker(completeMarker(userId, now()), marker._etag)
  return rounds + (await sweep(store, userId))
}

/**
 * Run the whole deletion. Every step is idempotent, so after any failure the
 * same call again finishes the job. Throws whatever the failing step threw,
 * with `started = true` if an earlier attempt may already have deleted data.
 *
 * With a token from before a completed deletion there is nothing left to do but
 * tidy up, and the answer says `alreadyDeleted`. The marker outlives every such
 * token, so a client whose first reply was lost always gets that answer.
 */
async function deleteAccount({ userId, iat, store, identity, now = Date.now }) {
  const deleted = (rounds) => ({ rounds, profile: true, identity: true })
  const already = async () => ({
    deleted: deleted(await sweep(store, userId)),
    alreadyDeleted: true,
  })

  const existing = await store.readMarker(userId)
  if (completedAt(existing) !== null && isRefused(iat, existing)) return already()

  // Before the first write, because this is what bad credentials break.
  let token
  try {
    token = await identity.connect()
  } catch (err) {
    err.started = isMarker(existing) && existing.state === 'pending'
    throw err
  }

  const marker = await beginDeletion(store, userId, iat)
  if (!marker) return already()
  return { deleted: deleted(await finishDeletion({ marker, token, store, identity, now })) }
}

/**
 * Finish deletions that have sat unfinished for a while. One that fails again
 * is reported and left for next time, without holding up the others.
 */
async function finishAbandoned({ store, identity, report, now = Date.now }) {
  const started = now()
  const before = Math.floor(started / 1000) - ABANDONED_AFTER_SECONDS
  const userIds = await store.listPendingUserIds(MARKER_TYPE, before)
  if (userIds.length === 0) return

  const token = await identity.connect()
  for (const userId of userIds) {
    if (now() - started > FINISH_BUDGET_MS) return
    try {
      const marker = await store.readMarker(userId)
      if (isMarker(marker) && marker.state === 'pending') {
        await finishDeletion({ marker, token, store, identity, now })
      }
    } catch (err) {
      report(err)
    }
  }
}

const GONE = { error: 'This account has been deleted.', code: 'account_deleted' }

/**
 * Wrap a `requireAuth` handler so it answers 410 once the account is being, or
 * has been, deleted, unless the token was issued after the deletion completed.
 * `writes(request)` says whether the request can store data and so needs the
 * second check. `afterwards` runs once the answer is known, and must not throw.
 *
 * The handler's `auth` gains what it needs to keep old and new data apart:
 *  - `tokenIat`: stamp this on everything stored.
 *  - `isLeftover(doc)`: an old token's document; treat it as not there.
 *  - `mayReplace(doc)`: false if `doc` is a returning user's and this token is
 *    an old one that passed the gate before the deletion.
 *
 * If cleaning up fails the answer is the 500 from `onError`, not 410: a client
 * stops on 410, and its retry is what gets the data removed.
 */
function withAccountGate({ store, writes, onError, respond, afterwards }, handler) {
  const answer = async (request, context, auth) => {
    const { userId } = auth
    const claimed = auth.claims && auth.claims.iat
    const tokenIat = Number.isFinite(claimed) ? claimed : undefined
    const gone = () => respond(410, GONE)
    try {
      const marker = await store.readMarker(userId)
      if (isMarker(marker)) await sweep(store, userId)
      if (isRefused(tokenIat, marker)) return gone()

      let response
      let failure
      try {
        response = await handler(request, context, {
          ...auth,
          tokenIat,
          isLeftover: (doc) => isMarker(marker) && !isAfterDeletion(doc.tokenIat, marker),
          // Only a document from a later token can be a returning user's, and
          // having read it guarantees the marker read sees the deletion.
          mayReplace: async (doc) =>
            !Number.isFinite(doc.tokenIat) ||
            doc.tokenIat <= tokenIat ||
            !isRefused(tokenIat, await store.readMarker(userId)),
        })
      } catch (err) {
        failure = err // may have stored something first, so still re-check
      }
      if (writes(request) && isRefused(tokenIat, await store.readMarker(userId))) {
        await sweep(store, userId)
        return gone()
      }
      if (failure) throw failure
      return response
    } catch (err) {
      return onError(err, context)
    }
  }
  return async (request, context, auth) => {
    const response = await answer(request, context, auth)
    await afterwards(context)
    return response
  }
}

module.exports = {
  MARKER_ID,
  COMPLETE_MARKER_TTL_SECONDS,
  pendingMarker,
  completeMarker,
  isRefused,
  sweep,
  deleteAccount,
  finishAbandoned,
  withAccountGate,
}
