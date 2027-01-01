/**
 * A phone with unsent edits meets a round another device changed (docs/MOBILE.md
 * §4). "A" is this database; "B" writes straight to the fake cloud.
 */
// fake-indexeddb must be installed before the Dexie singleton is imported.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import { updateRoundNotes } from '@/db/roundsRepo'
import { enterHoleScore, opsOf, receiveWatchMessage } from '@/db/scoreRepo'
import type { Round } from '@/db/types'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { conflictsIn, enterScore, type ScoreEntry } from '@/domain/scoreOps'
import { decidePush, toSyncPayload, type SyncRound } from '@/domain/sync'
import { LINK_VERSION, roundFromSeed, seedOf } from '@/domain/watchLink'
import { signInAs } from '@/test/account'
import { sync } from './syncClient'

const ME = 'email|a'
const id = VECTOR_SEED.id
const token = async () => 't'

type Doc = SyncRound & { serverTs: number }
const cloud = new Map<string, Doc>()
let clock = 0
let loseReply = false

function store(doc: SyncRound, version: number) {
  clock += 1
  cloud.set(doc.id, {
    ...structuredClone(doc),
    version,
    serverTs: clock,
    serverUpdatedAt: new Date(clock).toISOString(),
  })
}

/** Device B: pulls the latest, changes it and pushes. */
function other(change: { score?: Record<number, number | null>; notes?: string | null }) {
  const doc = structuredClone(cloud.get(id)!)
  for (const [hole, score] of Object.entries(change.score ?? {})) {
    const h = doc.holes[Number(hole) - 1]
    if (score === null) delete h.score
    else h.score = score
  }
  if (change.notes === null) delete doc.notes
  else if (change.notes !== undefined) doc.notes = change.notes
  doc.updatedAt = new Date().toISOString()
  store(doc, doc.version! + 1)
}

async function fakeFetch(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input, 'http://x')
  if (url.pathname.endsWith('/push')) {
    const { rounds } = JSON.parse(String(init?.body)) as { rounds: SyncRound[] }
    const results = rounds.map((r) => {
      const decision = decidePush(r, cloud.get(r.id) ?? null)
      if (decision.accepted) store(r, decision.version)
      return { id: r.id, accepted: decision.accepted, version: decision.version }
    })
    if (loseReply) throw new Error('reply lost')
    return Response.json({ results })
  }
  const since = Number(url.searchParams.get('since'))
  const rounds = [...cloud.values()].filter((d) => d.serverTs >= since)
  return Response.json({ rounds, maxTs: clock, maxId: '', hasMore: false, serverNow: Date.now() })
}

const syncA = () => sync(token, ME)
const tap = (hole: number, score: number | null) => enterHoleScore(id, hole, { score })
const held = async (key = id) => (await db.rounds.get(key))!
const scores = async (key = id) => (await held(key)).holes.slice(0, 3).map((h) => h.score ?? null)
const inCloud = () => cloud.get(id)!.holes.slice(0, 3).map((h) => h.score ?? null)
const conflicts = async () =>
  conflictsIn(await opsOf(id)).map((c) => [c.hole, [...c.values].sort()])
const copies = async () => (await db.rounds.toArray()).map((r) => r.id).filter((k) => k !== id)
const watchTap = (hole: number, entry: ScoreEntry, ops: Awaited<ReturnType<typeof opsOf>>) =>
  held().then((round) =>
    receiveWatchMessage(
      JSON.stringify({
      v: LINK_VERSION,
      kind: 'watch',
      device: 'w-00000001',
      sentAt: 1,
      rounds: [
        {
          seed: seedOf(round),
          ops: enterScore(ops, id, hole, entry, {
            device: 'w-00000001',
            now: Date.now(),
            newId: () => 'feedfeedfeedfeed',
          }),
        },
      ],
    }),
    ),
  )

const fresh = (): Round => ({
  ...roundFromSeed(VECTOR_SEED, '2026-06-01T12:00:00.000Z'),
  status: 'complete',
  owner: ME,
  dirty: 1,
})

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
  await signInAs(ME)
  cloud.clear()
  clock = 0
  loseReply = false
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('fetch', fakeFetch)
  await db.rounds.add(fresh())
})
afterEach(() => vi.unstubAllGlobals())

describe('another device puts a score back to an earlier value', () => {
  it('is taken, not mistaken for an echo', async () => {
    await tap(1, 5)
    await syncA()
    other({ score: { 1: 4 } })
    await syncA()
    other({ score: { 1: 5 } })
    await tap(2, 3)
    await syncA()
    expect(await scores()).toEqual([5, 3, null])
    expect(inCloud()).toEqual([5, 3, null])
    expect(await conflicts()).toEqual([])
  })

  it('is taken when it is a value this phone had already corrected', async () => {
    await tap(1, 5)
    await tap(1, 4)
    await syncA()
    other({ score: { 1: 5 } })
    await tap(2, 3)
    await syncA()
    expect(inCloud()).toEqual([5, 3, null])
    expect(await scores()).toEqual([5, 3, null])
  })
})

describe('a clean pull', () => {
  it('is not later mistaken for this phone’s own, newer, entry', async () => {
    await tap(1, 4)
    await syncA()
    other({ score: { 1: 5 } })
    await syncA()
    other({ score: { 1: 6 } })
    await tap(2, 3)
    await syncA()
    expect(await scores()).toEqual([6, 3, null])
    expect(inCloud()).toEqual([6, 3, null])
    expect(await conflicts()).toEqual([])
  })

  it('goes into the score log, so the watch is sent the cloud’s score', async () => {
    await tap(1, 4)
    await syncA()
    other({ score: { 1: 5 } })
    await syncA()
    const ops = (await opsOf(id)).filter((o) => o.hole === 1)
    expect(ops.map((o) => o.value)).toEqual([4, 5])
    expect(ops[1].over).toEqual([ops[0].id])
  })

  it('lets the watch correct the pulled score afterwards', async () => {
    await tap(1, 4)
    await syncA()
    other({ score: { 1: 5 } })
    await syncA()
    await watchTap(1, { score: 6 }, await opsOf(id))
    await syncA()
    expect(inCloud()).toEqual([6, null, null])
    expect(await conflicts()).toEqual([])
  })

  it('shows both scores if the watch changed one without having seen it', async () => {
    await tap(1, 4)
    await syncA()
    const seen = await opsOf(id)
    other({ score: { 1: 5 } })
    await syncA()
    await watchTap(1, { score: 6 }, seen)
    expect(await conflicts()).toEqual([[1, [5, 6]]])
  })
})

describe('both devices changed the same score', () => {
  it('shows both', async () => {
    await tap(1, 4)
    await syncA()
    other({ score: { 1: 5 } })
    await tap(1, 6)
    await syncA()
    expect(await conflicts()).toEqual([[1, [5, 6]]])
  })

  it('shows a score against a clear', async () => {
    await tap(1, 4)
    await syncA()
    other({ score: { 1: null } })
    await tap(1, 6)
    await syncA()
    expect(await conflicts()).toEqual([[1, [6, null]]])
  })
})

describe('only one side changed a score', () => {
  it('keeps this phone’s, however often the other device wrote meanwhile', async () => {
    await tap(1, 4)
    await syncA()
    other({ score: { 2: 5 } })
    other({ score: { 3: 5 } })
    await tap(1, 6)
    await syncA()
    expect(inCloud()).toEqual([6, 5, 5])
    expect(await conflicts()).toEqual([])
  })

  it('takes a clear made on the other device', async () => {
    await tap(1, 4)
    await syncA()
    other({ score: { 1: null } })
    await tap(2, 3)
    await syncA()
    expect(inCloud()).toEqual([null, 3, null])
    expect(await conflicts()).toEqual([])
  })
})

describe('with no record of what the server last had', () => {
  it('shows both scores rather than choose', async () => {
    await tap(1, 4)
    await syncA()
    await tap(2, 3)
    await db.rounds.where('id').equals(id).modify((r) => void delete r.base)
    other({ score: { 1: 5 } })
    await syncA()
    expect(await conflicts()).toEqual([[1, [4, 5]]])
  })

  it('does the same when a push went unanswered and others wrote after it', async () => {
    await tap(1, 4)
    await syncA()
    await tap(1, 5)
    loseReply = true
    await syncA()
    loseReply = false
    other({ score: { 1: 4 } }) // back to what this phone last heard the server had
    await tap(2, 3)
    await syncA()
    expect(await conflicts()).toEqual([[1, [4, 5]]])
  })
})

describe('the record of what the server had', () => {
  it('never leaves the phone', async () => {
    await tap(1, 4)
    await syncA()
    expect((await held()).base).toBeUndefined() // a clean card is its own base
    await tap(1, 5)
    expect((await held()).base?.holes[0].score).toBe(4)
    expect(toSyncPayload(await held())).not.toHaveProperty('base')
    await syncA()
    expect(cloud.get(id)).not.toHaveProperty('base')
  })
})

describe('an unsent conflict copy meeting another under the same id', () => {
  it('is kept whole beside it', async () => {
    const copy = `${id}~1`
    await db.rounds.clear()
    await db.rounds.add({ ...fresh(), id: copy })
    await enterHoleScore(copy, 1, { score: 4 })
    // Another device's unrelated copy took the same id first.
    store(toSyncPayload({ ...fresh(), id: copy, holes: fresh().holes.map((h) => ({ ...h, score: 7 })) }), 1)
    await syncA()
    expect(await scores(copy)).toEqual([7, 7, 7])
    expect(await scores(`${id}~2`)).toEqual([4, null, null])
  })
})

describe('notes', () => {
  beforeEach(async () => {
    await updateRoundNotes(id, 'first')
    await tap(1, 4)
    await syncA()
  })
  const note = async () => (await held()).notes ?? ''

  it('takes the other device’s, without a copy, if only it changed the note', async () => {
    other({ notes: 'theirs' })
    await tap(2, 3)
    await syncA()
    expect(await note()).toBe('theirs')
    expect(await copies()).toEqual([])
  })

  it('stays cleared if the other device cleared it', async () => {
    other({ notes: null })
    await tap(2, 3)
    await syncA()
    expect(await note()).toBe('')
    expect(cloud.get(id)!.notes).toBeUndefined()
    expect(await copies()).toEqual([])
  })

  it('stays cleared if this phone cleared it', async () => {
    await updateRoundNotes(id, '')
    other({ score: { 3: 5 } })
    await syncA()
    expect(await note()).toBe('')
    expect(cloud.get(id)!.notes ?? '').toBe('')
    expect(await copies()).toEqual([])
  })

  it('keeps both, on a copy, only if both changed it', async () => {
    other({ notes: 'theirs' })
    await updateRoundNotes(id, 'mine')
    await syncA()
    expect(await note()).toBe('theirs')
    expect((await held(`${id}~1`)).notes).toBe('mine')
  })
})

describe('a round this phone has only written a note on', () => {
  it('takes the other device’s scores without making a copy', async () => {
    await syncA()
    await updateRoundNotes(id, 'mine')
    other({ score: { 1: 5 } })
    await syncA()
    expect(await scores()).toEqual([5, null, null])
    expect((await held()).notes).toBe('mine')
    expect(cloud.get(id)!.notes).toBe('mine')
    expect(await copies()).toEqual([])
  })
})
