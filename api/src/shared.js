'use strict'

/** Small helpers shared by the functions. */

function json(status, obj) {
  return { status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) }
}

module.exports = { json }
