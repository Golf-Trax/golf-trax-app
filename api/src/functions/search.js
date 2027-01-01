'use strict'

const { app } = require('@azure/functions')
const { json } = require('../shared')
const { courseLookup, normalizeQuery } = require('../course-lookup')
const { proxyClientIp } = require('../share-request')

/**
 * GET /api/search?search_query=...  →  GolfCourseAPI /v1/search
 * Mirrors the upstream response shape ({ courses: [...] }). Cached and
 * rate limited — see course-lookup.js.
 */
app.http('search', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'search',
  handler: async (request, context) => {
    const query = normalizeQuery(request.query.get('search_query'))
    // The app never searches for fewer than two characters.
    if (query.length < 2) return json(200, { courses: [] })
    return courseLookup.lookup({
      kind: 'search',
      value: query,
      ip: proxyClientIp(request, context),
      context,
    })
  },
})
