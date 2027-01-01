import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import { deleteRound, getRound, updateRoundNotes } from '@/db/roundsRepo'
import { enterHoleScore, opsOf } from '@/db/scoreRepo'
import { VECTOR_SEED } from '@/domain/scoreVectors'
import { roundFromSeed } from '@/domain/watchLink'
import { clearAccountRounds } from '@/sync/syncClient'
import { startVault, type VaultKeeper, type VaultPlugin } from './vault'

const NOW = Date.parse('2026-06-01T13:00:00Z')
const fresh = (id = 'r1') => ({
  ...roundFromSeed({ ...VECTOR_SEED, id }, '2026-06-01T12:00:00.000Z'),
  dirty: 0 as const,
})

/** Native files. `hold` keeps writes unfinished until released, in any order. */
class FakeVault implements VaultPlugin {
  files = new Map<string, string>()
  writing = 0
  overlapped = false
  hold: (() => void)[] | null = null
  failures = 0

  async put({ id, text }: { id: string; text: string }) {
    if (this.writing++ > 0) this.overlapped = true
    try {
      if (this.hold) await new Promise<void>((go) => this.hold!.push(go))
      if (this.failures > 0) {
        this.failures -= 1
        throw new Error('disk full')
      }
      this.files.set(id, text)
    } finally {
      this.writing -= 1
    }
  }
  async remove({ id }: { id: string }) {
    this.files.delete(id)
  }
  async all() {
    return { items: [...this.files].map(([id, text]) => ({ id, text })) }
  }
  saved(id: string) {
    const text = this.files.get(id)
    return text === undefined ? undefined : JSON.parse(text)
  }
}

const TABLES = () => [db.rounds, db.scoreOps, db.linkState, db.courses, db.syncState, db.profile]
const wipe = () => Promise.all(TABLES().map((t) => t.clear()))

let keepers: VaultKeeper[] = []
async function launch(files: FakeVault) {
  const k = startVault(files, () => Promise.resolve())
  keepers.push(k)
  await k.restored
  await k.settled()
  return k
}
/** The app dies: nothing it was doing continues. */
function kill() {
  keepers.forEach((k) => k.stop())
  keepers = []
}

let vault: FakeVault
beforeEach(async () => {
  await wipe()
  vault = new FakeVault()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  kill()
  vi.restoreAllMocks()
})

describe('copying rounds out', () => {
  it('backs up rounds from before the vault existed', async () => {
    await db.rounds.bulkAdd([fresh('r1'), fresh('r2')])
    await launch(vault)
    expect([...vault.files.keys()].sort()).toEqual(['r1', 'r2'])
  })

  it('writes the round and its ops after a score, and after a notes edit', async () => {
    await db.rounds.add(fresh())
    const k = await launch(vault)
    await enterHoleScore('r1', 1, { score: 5 }, NOW)
    await k.settled()
    expect(vault.saved('r1').round.holes[0].score).toBe(5)
    expect(vault.saved('r1').ops).toEqual(await opsOf('r1'))
    await updateRoundNotes('r1', 'windy')
    await k.settled()
    expect(vault.saved('r1').round.notes).toBe('windy')
  })

  it('follows a round written by a cloud pull', async () => {
    const k = await launch(vault)
    await db.transaction('rw', db.rounds, db.syncState, () =>
      db.rounds.put({ ...fresh(), owner: 'auth0|a', version: 3 }),
    )
    await k.settled()
    expect(vault.saved('r1').round.version).toBe(3)
  })

  it('never lets an older snapshot land on a newer one, however slow the disk', async () => {
    await db.rounds.add(fresh())
    const k = await launch(vault)
    vault.hold = []
    for (let score = 1; score <= 6; score++) await enterHoleScore('r1', 1, { score }, NOW + score)
    expect(k.unsaved()).toEqual(['r1'])
    while (k.unsaved().length > 0) {
      vault.hold.splice(0).forEach((go) => go())
      await new Promise((r) => setTimeout(r))
    }
    expect(vault.overlapped).toBe(false)
    expect(vault.saved('r1').round.holes[0].score).toBe(6)
  })

  it('does not count a failed write as saved, and tries again', async () => {
    await db.rounds.add(fresh())
    const k = await launch(vault)
    vault.hold = []
    vault.failures = 1
    await enterHoleScore('r1', 1, { score: 5 }, NOW)
    await expect.poll(() => vault.hold!.length).toBe(1)
    vault.hold.splice(0).forEach((go) => go())
    await expect.poll(() => vault.hold!.length).toBe(1)
    expect(k.unsaved()).toEqual(['r1'])
    expect(vault.saved('r1').round.holes[0].score).toBeUndefined()
    const second = vault.hold.splice(0)
    vault.hold = null
    second.forEach((go) => go())
    await k.settled()
    expect(k.unsaved()).toEqual([])
    expect(vault.saved('r1').round.holes[0].score).toBe(5)
  })
})

describe('putting rounds back', () => {
  async function playThenDie(round = fresh()) {
    await db.rounds.add(round)
    const k = await launch(vault)
    await enterHoleScore(round.id, 1, { score: 5, putts: 2 }, NOW)
    await enterHoleScore(round.id, 2, { score: 3 }, NOW + 1)
    await updateRoundNotes(round.id, 'windy')
    await k.settled()
    kill()
  }

  it('restores everything after IndexedDB is wiped', async () => {
    await playThenDie()
    const [round, ops] = [await getRound('r1'), await opsOf('r1')]
    await wipe()
    await launch(vault)
    expect(await getRound('r1')).toEqual(round)
    expect(await opsOf('r1')).toEqual(ops)
  })

  it('restores a round whose course data lacks a stroke index or a length', async () => {
    const round = fresh()
    round.holes = round.holes.map((h, i) =>
      i === 0 ? ({ holeNumber: h.holeNumber, par: h.par } as typeof h) : h,
    )
    await playThenDie(round)
    await wipe()
    await launch(vault)
    expect((await getRound('r1'))?.holes[0].score).toBe(5)
  })

  it('merges only the scores IndexedDB lost, keeping newer ones', async () => {
    await playThenDie()
    const late = (await opsOf('r1')).filter((o) => o.hole === 2)
    await db.scoreOps.bulkDelete(late.map((o) => [o.round, o.id] as [string, string]))
    const r = (await db.rounds.get('r1'))!
    r.holes[1].score = undefined
    await db.rounds.put(r)
    await enterHoleScore('r1', 3, { score: 4 }, NOW + 9)
    const k = await launch(vault)
    expect((await getRound('r1'))?.holes.slice(0, 3).map((h) => h.score)).toEqual([5, 3, 4])
    await k.settled()
    expect(vault.saved('r1').round.holes.slice(0, 3).map((h: { score?: number }) => h.score)).toEqual([5, 3, 4])
  })

  it('a score entered before the restore ran cannot erase what the vault alone holds', async () => {
    await playThenDie()
    await wipe()
    await db.rounds.add(fresh())
    const k = startVault(vault, () => Promise.resolve())
    keepers.push(k)
    await enterHoleScore('r1', 4, { score: 6 }, NOW + 20)
    await k.restored
    await k.settled()
    expect(vault.saved('r1').round.holes.slice(0, 4).map((h: { score?: number }) => h.score)).toEqual([
      5, 3, undefined, 6,
    ])
  })

  it('does not bring back a deleted round, even if the app died before the file went', async () => {
    await playThenDie()
    await deleteRound('r1')
    expect(vault.files.has('r1')).toBe(true)
    await launch(vault)
    expect(await db.rounds.get('r1')).toBeUndefined()
    expect(vault.files.has('r1')).toBe(false)
  })

  it('removes the file when a round is deleted, here or by another device', async () => {
    await db.rounds.bulkAdd([fresh('r1'), { ...fresh('r2'), owner: 'auth0|a', version: 1 }])
    const k = await launch(vault)
    await deleteRound('r1')
    await db.rounds.update('r2', { deletedAt: new Date(NOW).toISOString() })
    await k.settled()
    expect(vault.files.size).toBe(0)
  })

  it('forgets account rounds at sign-out and keeps this phone’s own', async () => {
    await db.rounds.bulkAdd([fresh('mine'), { ...fresh('theirs'), owner: 'auth0|a', version: 1 }])
    const k = await launch(vault)
    await clearAccountRounds()
    await k.settled()
    expect([...vault.files.keys()]).toEqual(['mine'])
  })

  it('does not bring account rounds back if the app died during sign-out', async () => {
    await playThenDie({ ...fresh(), owner: 'auth0|a' } as never)
    await clearAccountRounds()
    await db.linkState.clear() // the sync row alone must be enough
    await launch(vault)
    expect(await db.rounds.count()).toBe(0)
    expect(vault.files.size).toBe(0)
  })

  it('restores account rounds when the database itself was lost', async () => {
    await playThenDie({ ...fresh(), owner: 'auth0|a' } as never)
    await wipe()
    await launch(vault)
    expect((await getRound('r1'))?.owner).toBe('auth0|a')
  })

  it('leaves a file it cannot read alone and restores the rest', async () => {
    await playThenDie()
    await wipe()
    vault.files.set('odd', '{"v":2}')
    vault.files.set('torn', '{"v":1,"rou')
    await launch(vault)
    expect(await getRound('r1')).toBeDefined()
    expect([...vault.files.keys()].sort()).toEqual(['odd', 'r1', 'torn'])
  })

  it('writes nothing over a vault it could not read, and restores once it can', async () => {
    await playThenDie()
    await wipe()
    const all = vi.spyOn(vault, 'all').mockRejectedValueOnce(new Error('busy'))
    await launch(vault)
    expect(all).toHaveBeenCalledTimes(2)
    expect((await getRound('r1'))?.holes[0].score).toBe(5)
  })
})
