'use strict'

/**
 * Cosmos side of account deletion (decisions are in `account-delete.js`).
 *
 * The marker lives in `rounds`, not `profile`, for two reasons: `rounds` is the
 * container provisioned with TTL enabled (`--ttl -1`), so the marker can expire
 * by itself, whereas `profile` has no TTL and would ignore it; and sharing the
 * rounds' partition is what gives marker and round writes a single order.
 *
 * SESSION is requested explicitly because the SDK records session tokens but
 * only SENDS one when the request (or client) names this level. Without it a
 * read may come from a replica that has not yet seen this process's last write,
 * and the race argument in `account-delete.js` fails. It requires the account's
 * default consistency to be Session or stronger (Session is Azure's default).
 */

const { roundsContainer, profileContainer } = require('./cosmos')
const { MARKER_ID } = require('./account-delete')

const SESSION = { consistencyLevel: 'Session' }

/** Conditional writes lose quietly: gone (404), already there (409), or changed (412). */
async function succeeded(operation) {
  try {
    await operation()
    return true
  } catch (err) {
    if ([404, 409, 412].includes(err.code)) return false
    throw err
  }
}

const ifMatch = (etag) => ({ accessCondition: { type: 'IfMatch', condition: etag } })

/** The SDK resolves a missing item with no resource; tolerate a throw as well. */
async function readOrNull(item) {
  try {
    const { resource } = await item.read({ ...SESSION })
    return resource || null
  } catch (err) {
    if (err.code === 404) return null
    throw err
  }
}

const accountStore = {
  readMarker: (userId) => readOrNull(roundsContainer().item(MARKER_ID, userId)),

  /** Replace the marker with this etag, or create it if none is given. False if outrun. */
  writeMarker: (doc, etag) =>
    succeeded(() =>
      etag
        ? roundsContainer().item(doc.id, doc.userId).replace(doc, ifMatch(etag))
        : roundsContainer().items.create(doc),
    ),

  /** Users whose deletion is unfinished and untouched since `before` (epoch seconds). */
  async listPendingUserIds(type, before) {
    const { resources } = await roundsContainer()
      .items.query({
        query:
          "SELECT c.userId FROM c WHERE c.type = @type AND c.state = 'pending' AND c._ts < @before",
        parameters: [
          { name: '@type', value: type },
          { name: '@before', value: before },
        ],
      })
      .fetchAll()
    return resources.map((r) => r.userId)
  },

  /** `{ id, _etag }` per round; with `cutoff`, only those no later token wrote. */
  async listRounds(userId, limit, cutoff) {
    const parameters = [
      { name: '@marker', value: MARKER_ID },
      { name: '@limit', value: limit },
    ]
    let where = 'c.id != @marker'
    if (cutoff !== null) {
      where += ' AND (NOT IS_DEFINED(c.tokenIat) OR c.tokenIat <= @cutoff)'
      parameters.push({ name: '@cutoff', value: cutoff })
    }
    const { resources } = await roundsContainer()
      .items.query(
        { query: `SELECT c.id, c._etag FROM c WHERE ${where} OFFSET 0 LIMIT @limit`, parameters },
        { partitionKey: userId, ...SESSION },
      )
      .fetchAll()
    return resources
  },

  /** True if this call removed it; false if it was already gone or replaced. */
  deleteRound: (userId, { id, _etag }) =>
    succeeded(() => roundsContainer().item(id, userId).delete(ifMatch(_etag))),

  readProfile: (userId) => readOrNull(profileContainer().item(userId, userId)),

  deleteProfile: ({ id, userId, _etag }) =>
    succeeded(() => profileContainer().item(id, userId).delete(ifMatch(_etag))),
}

module.exports = { accountStore }
