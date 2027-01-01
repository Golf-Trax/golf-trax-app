'use strict'

const { app } = require('@azure/functions')
const { json } = require('../shared')
const { courseLookup } = require('../course-lookup')
const { proxyClientIp } = require('../share-request')

/**
 * GET /api/courses/{id}  →  GolfCourseAPI /v1/courses/{id}
 * Cached and rate limited — see course-lookup.js.
 */
app.http('courses', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'courses/{id}',
  handler: async (request, context) => {
    const id = request.params.id
    // Course ids are opaque slugs (e.g. "yasc0cpx"), not just digits. Allow the
    // URL-safe id charset and reject anything else (defends the upstream path
    // against traversal / injection).
    if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return json(400, { error: 'Invalid course id.' })
    // Hand-entered courses have negative ids; the supplier has none of them.
    if (/^-\d+$/.test(id)) return json(404, { error: 'Course not found.' })
    return courseLookup.lookup({ kind: 'course', value: id, ip: proxyClientIp(request, context), context })
  },
})
