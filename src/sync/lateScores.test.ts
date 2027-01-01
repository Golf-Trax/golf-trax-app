/**
 * Scores the cloud never received must survive a pull, a resync and a sign-out
 * (docs/MOBILE.md §4, §5).
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signInAs } from '@/test/account'
import { db } from '@/db/db'
import {
  buildPhoneMessage,
  enterHoleScore,
  finishScoredRound,
  opsOf,
  receiveWatchMessage,
} from '@/db/scoreRepo'
import type { Round } from '@/db/types'
import { conflictsIn, enterScore, type ScoreOp } from '@/domain/scoreOps'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { decidePush, type SyncRound } from '@/domain/sync'
import { roundFromSeed } from '@/domain/watchLink'
import { clearAccountRounds, sync } from './syncClient'

const USER = 'email|1'
const ID = VECTOR_SEED.id
const token = async () => 'tok'
let stored: Map<string, SyncRound & { ts: number }>
let clock: number
let loseReply: boolean
let resync: boolean

const server = {
  write(r: SyncRound, version: number) {
    stored.set(r.id, { ...structuredClone(r), version, ts: ++clock })
  },
  push(rounds: SyncRound[]) {
    return rounds.map((r) => {
      const d = decidePush(r, stored.get(r.id) ?? null)
      if (d.accepted) this.write(r, d.version)
      return { id: r.id, accepted: d.accepted, version: d.version }
    })
  },
}

beforeEach(async () => {
  stored = new Map()
  clock = Date.now()
  loseReply = resync = false
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/sync/push')) {
      const results = server.push(JSON.parse(String(init?.body)).rounds)
      if (loseReply) throw new TypeError('connection lost')
      return Response.json({ results })
    }
    const since = Number(new URL(url, 'http://x').searchParams.get('since'))
    if (resync && since > 0) return Response.json({ resync: true })
    const rounds = [...stored.values()].filter((r) => r.ts >= since)
    return Response.json({
      rounds: rounds.map((r) => ({ ...r, ts: undefined })),
      maxTs: Math.max(since, ...rounds.map((r) => r.ts)),
      hasMore: false,
    })
  })
  await Promise.all(db.tables.map((t) => t.clear()))
  await signInAs(USER)
  await db.rounds.add(roundFromSeed(VECTOR_SEED, new Date().toISOString()))
})
afterEach(() => vi.unstubAllGlobals())

let n = 0
const byWatch = (hole: number, score: number, ops: ScoreOp[] = []) =>
  enterScore(ops, ID, hole, { score }, {
    device: 'w-00000002',
    now: Date.now(),
    newId: () => (++n).toString(16).padStart(16, 'f'),
  })
const deliver = (ops: ScoreOp[]) =>
  receiveWatchMessage(
    JSON.stringify({ v: 1, kind: 'watch', device: 'w-00000002', sentAt: 1, rounds: [{ seed: VECTOR_SEED, ops }] }),
  )
const local = async () => (await db.rounds.get(ID)) as Round
const score = (r: { holes: Round['holes'] } | undefined, hole: number) =>
  r?.holes.find((h) => h.holeNumber === hole)?.score

async function finishAndPush() {
  await enterHoleScore(ID, 1, { score: 5 })
  await finishScoredRound(ID)
  await sync(token, USER)
}

describe('a pull', () => {
  it('keeps a watch score that arrived after a push whose reply was lost', async () => {
    loseReply = true
    await finishAndPush()
    await deliver(byWatch(2, 6))
    loseReply = false
    expect(await sync(token, USER)).toBe('synced')
    expect(score(await local(), 2)).toBe(6)
    expect(score(stored.get(ID), 2)).toBe(6) // and the cloud has it, in the same sync
    expect(await local()).toMatchObject({ dirty: 0, version: 2, owner: USER })
    const sent = (await buildPhoneMessage(null)).rounds[0].ops
    expect(sent.filter((o) => o.hole === 2 && o.field === 'score').map((o) => o.value)).toEqual([6])
  })

  /** Another device makes hole 1 a 4, after the 5 here reached the cloud. */
  function correctedElsewhere() {
    const other = structuredClone(stored.get(ID)!)
    other.holes[0].score = 4
    other.updatedAt = new Date(Date.now() + 1000).toISOString()
    server.write(other, 2)
  }

  it('shows both when another device really entered something else, once', async () => {
    await finishAndPush()
    correctedElsewhere()
    await enterHoleScore(ID, 1, { score: 7 }) // and this phone changed it too
    await enterHoleScore(ID, 2, { score: 3 })
    await sync(token, USER)
    await sync(token, USER)
    const r = await local()
    expect(score(r, 2)).toBe(3)
    const conflicts = conflictsIn(await opsOf(ID))
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].values.sort()).toEqual([4, 7])
    expect(stored.get(ID)).toMatchObject({ version: 3 })
  })

  it('takes a correction made elsewhere to a score this phone left alone', async () => {
    await finishAndPush()
    correctedElsewhere()
    await enterHoleScore(ID, 2, { score: 3 })
    await sync(token, USER)
    await sync(token, USER)
    const r = await local()
    expect([score(r, 1), score(r, 2)]).toEqual([4, 3])
    expect(conflictsIn(await opsOf(ID))).toEqual([])
    expect(stored.get(ID)).toMatchObject({ version: 3 })
  })

  it('still lets a delete win', async () => {
    await finishAndPush()
    server.write({ ...stored.get(ID)!, deletedAt: new Date().toISOString() }, 2)
    await enterHoleScore(ID, 2, { score: 3 })
    await sync(token, USER)
    expect((await local()).deletedAt).toBeDefined()
  })
})

it('a resync keeps scores the cloud refused, and drops what it no longer has', async () => {
  await finishAndPush()
  await db.rounds.add({ ...(await local()), id: 'old', dirty: 0 })
  server.write({ ...stored.get(ID)!, notes: 'x' }, 2)
  await enterHoleScore(ID, 2, { score: 3 })
  resync = true
  await sync(token, USER)
  expect(await db.rounds.get('old')).toBeUndefined()
  expect(score(await local(), 2)).toBe(3)
  expect(score(stored.get(ID), 2)).toBe(3)
})

describe('signing out', () => {
  it('leaves the watch its scores, and takes them when the owner is back', async () => {
    await finishAndPush()
    const late = byWatch(2, 6)
    await clearAccountRounds()
    expect((await buildPhoneMessage(null)).gone).toEqual([])
    await deliver(late)
    expect(await db.rounds.count()).toBe(0) // not handed to whoever is next

    await signInAs(USER)
    await sync(token, USER)
    await deliver(late)
    expect(score(await local(), 2)).toBe(6)
    expect(await local()).toMatchObject({ owner: USER, dirty: 1 })
    expect(await db.linkState.get(`cleared:${ID}`)).toBeUndefined()
  })
})
