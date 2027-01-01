import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import { getRound } from '@/db/roundsRepo'
import { enterHoleScore } from '@/db/scoreRepo'
import { enterScore, finishRound, type ScoreOp } from '@/domain/scoreOps'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { roundFromSeed, type PhoneMessage } from '@/domain/watchLink'
import type { InboundMessage } from '@/native/watchBridge'
import { useActiveRound } from '@/store/activeRound'
import * as controller from '@/sync/controller'
import { coalesce, startLink, type Link, type LinkBridge } from './link'

let n = 0
const ctx = () => ({
  device: 'w-00000002',
  now: Date.now(),
  newId: () => (++n).toString(16).padStart(16, '0'),
})
const fromWatch = (ops: ScoreOp[], seed = VECTOR_SEED) =>
  JSON.stringify({ v: 1, kind: 'watch', device: 'w-00000002', sentAt: 0, rounds: [{ seed, ops }] })
const scored = (hole: number, score: number) => fromWatch(enterScore([], 'r1', hole, { score }, ctx()))

class FakeBridge implements LinkBridge {
  disk: InboundMessage[] = []
  sent: PhoneMessage[] = []
  failPublish = 0
  private listeners = new Set<(m: InboundMessage) => void>()

  /** The OS stores it, then tells JavaScript if it is running. */
  arrive(text: string) {
    const m = { id: `m${++n}`, text }
    this.disk.push(m)
    this.listeners.forEach((fn) => fn(m))
  }
  async publish({ message }: { message: string }) {
    if (this.failPublish-- > 0) throw new Error('no radio')
    this.sent.push(JSON.parse(message))
  }
  async pending() {
    return { messages: [...this.disk] }
  }
  async done({ ids }: { ids: string[] }) {
    this.disk = this.disk.filter((m) => !ids.includes(m.id))
  }
  async addListener(_event: 'message', fn: (m: InboundMessage) => void) {
    this.listeners.add(fn)
    return { remove: async () => void this.listeners.delete(fn) }
  }
  lastScores() {
    return this.sent[this.sent.length - 1].rounds[0].ops
      .filter((o) => o.field === 'score')
      .map((o) => [o.hole, o.value])
  }
}

let bridge: FakeBridge
let link: Link | null = null
const instant = () => new Promise<void>((done) => setTimeout(done))
async function start() {
  link = await startLink(bridge, instant)
  await link.idle()
  return link
}

beforeEach(async () => {
  await Promise.all([db.rounds, db.scoreOps, db.linkState, db.courses].map((t) => t.clear()))
  useActiveRound.getState().clear()
  bridge = new FakeBridge()
  await db.rounds.add(roundFromSeed(VECTOR_SEED, new Date().toISOString()))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  await link?.stop()
  link = null
  vi.restoreAllMocks()
})

describe('messages from the watch', () => {
  it('stores what waited while the app was closed, and sends the result back', async () => {
    bridge.disk = [
      { id: 'a', text: scored(1, 5) },
      { id: 'b', text: scored(2, 3) },
    ]
    await start()
    expect((await getRound('r1'))?.holes.slice(0, 2).map((h) => h.score)).toEqual([5, 3])
    expect(bridge.disk).toEqual([])
    expect(bridge.lastScores()).toEqual([[1, 5], [2, 3]])
  })

  it('stores a message that arrives while running', async () => {
    const l = await start()
    bridge.arrive(scored(1, 5))
    await l.idle()
    expect((await getRound('r1'))?.holes[0].score).toBe(5)
    expect(bridge.disk).toEqual([])
  })

  it('survives a crash after storing but before reporting done', async () => {
    bridge.disk = [{ id: 'a', text: scored(1, 5) }]
    const done = vi.spyOn(bridge, 'done').mockReturnValue(new Promise(() => {})) // never returns
    const dying = await startLink(bridge, instant)
    await expect.poll(() => done.mock.calls.length).toBe(1)
    await dying.stop()
    const ops = await db.scoreOps.toArray()

    const disk = bridge.disk
    expect(disk).toHaveLength(1)
    bridge = new FakeBridge()
    bridge.disk = disk
    await start()
    expect(bridge.disk).toEqual([])
    expect(await db.scoreOps.toArray()).toEqual(ops)
    expect((await getRound('r1'))?.holes[0].score).toBe(5)
  })

  it('keeps a message it could not store, without holding up later ones', async () => {
    const add = vi.spyOn(db.scoreOps, 'bulkPut').mockRejectedValueOnce(new Error('disk full'))
    bridge.disk = [
      { id: 'bad', text: scored(1, 5) },
      { id: 'good', text: scored(2, 3) },
    ]
    const l = await start()
    expect(bridge.disk.map((m) => m.id)).toEqual(['bad'])
    expect((await getRound('r1'))?.holes[1].score).toBe(3)
    add.mockRestore()
    l.resume()
    await l.idle()
    expect(bridge.disk).toEqual([])
    expect((await getRound('r1'))?.holes[0].score).toBe(5)
  })

  it('a round finished on the watch is finished here too', async () => {
    const sync = vi.spyOn(controller, 'triggerSync').mockImplementation(() => {})
    await db.courses.add({ id: VECTOR_SEED.courseId, cachedAt: '' } as never)
    const score = enterScore([], 'r1', 1, { score: 5 }, ctx())
    bridge.disk = [{ id: 'a', text: fromWatch([...score, ...finishRound(score, 'r1', ctx())]) }]
    await start()
    expect((await getRound('r1'))?.status).toBe('complete')
    expect((await db.courses.get(VECTOR_SEED.courseId))?.lastPlayedDate).toBe(
      new Date(VECTOR_SEED.date).toISOString(),
    )
    expect(sync).toHaveBeenCalledTimes(1)
  })
})

describe('messages to the watch', () => {
  it('sends again when the watch lacks scores it was sent, but only once for each', async () => {
    await enterHoleScore('r1', 1, { score: 5 })
    await start()
    const before = bridge.sent.length
    bridge.arrive(fromWatch([]))
    await link!.idle()
    expect(bridge.sent).toHaveLength(before + 1)
    expect(bridge.lastScores()).toEqual([[1, 5]])
    bridge.arrive(fromWatch([]))
    await link!.idle()
    expect(bridge.sent).toHaveLength(before + 1)
  })

  it('tells a watch long out of touch that an old finished round is safe here', async () => {
    await enterHoleScore('r1', 1, { score: 5 })
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString()
    await db.rounds.update('r1', { status: 'complete', updatedAt: old })
    await start()
    expect(bridge.sent[bridge.sent.length - 1].rounds).toEqual([])
    const ops = await db.scoreOps.toArray()
    bridge.arrive(fromWatch(ops))
    await link!.idle()
    expect(bridge.lastScores()).toEqual([[1, 5]])
  })

  it('stops trying to send after a while, and starts again at the next change', async () => {
    await start()
    bridge.failPublish = Infinity
    await enterHoleScore('r1', 1, { score: 5 })
    await link!.idle()
    bridge.failPublish = 0
    await enterHoleScore('r1', 2, { score: 3 })
    await link!.idle()
    expect(bridge.lastScores().sort()).toEqual([[1, 5], [2, 3]])
  })

  it('sends after a score, and the last one sent has every score', async () => {
    const l = await start()
    const before = bridge.sent.length
    for (let hole = 1; hole <= 5; hole++) await enterHoleScore('r1', hole, { score: 4 })
    await l.idle()
    expect(bridge.sent.length).toBeGreaterThan(before)
    expect(bridge.lastScores()).toHaveLength(5)
  })

  it('sends after a change that was not a score entry', async () => {
    const l = await start()
    const before = bridge.sent.length
    await db.rounds.update('r1', { deletedAt: new Date().toISOString() })
    await l.idle()
    expect(bridge.sent.length).toBeGreaterThan(before)
    expect(bridge.sent[bridge.sent.length - 1].gone).toEqual(['r1'])
  })

  it('tries again when sending fails', async () => {
    bridge.failPublish = 2
    await start()
    expect(bridge.sent).toHaveLength(1)
  })

  it('names the round on screen as the active one', async () => {
    const newer = new Date(Date.now() + 1000).toISOString()
    await db.rounds.add(roundFromSeed({ ...VECTOR_SEED, id: 'r2' }, newer))
    const l = await start()
    expect(bridge.sent[bridge.sent.length - 1].active).toBe('r2')
    await useActiveRound.getState().load('r1')
    await l.idle()
    expect(bridge.sent[bridge.sent.length - 1].active).toBe('r1')
  })
})

it('coalesce runs once more for requests made during a run, and never overlaps', async () => {
  let running = 0
  let runs = 0
  const c = coalesce(async () => {
    expect(++running).toBe(1)
    runs += 1
    if (runs === 1) for (let i = 0; i < 10; i++) c.request()
    await instant()
    running -= 1
  }, instant)
  c.request()
  await c.idle()
  expect(runs).toBe(2)
})
