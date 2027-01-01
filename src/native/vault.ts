/**
 * A second copy of every round in native files (docs/MOBILE.md §6), because a
 * web view's IndexedDB can be cleared by the OS or lost to corruption.
 *
 * The vault follows IndexedDB. Each write reads the round afresh inside that
 * round's own queue, so writes cannot land out of order and an older snapshot
 * can never replace a newer one. A file is only ever overwritten once whatever it
 * held that IndexedDB lacks has been put back.
 */
import { registerPlugin } from '@capacitor/core'
import { baseBeforeEdit } from '@/domain/serverCard'
import { db } from '@/db/db'
import { mergeRounds, opsOf } from '@/db/scoreRepo'
import type { Round } from '@/db/types'
import { parseOp, type ScoreOp } from '@/domain/scoreOps'
import { parseSeed, seedOf } from '@/domain/watchLink'
import { onRoundStored } from '@/watch/roundChanges'

export interface VaultPlugin {
  /** Resolves only once the text is synced to disk under its final name. */
  put(options: { id: string; text: string }): Promise<void>
  remove(options: { id: string }): Promise<void>
  all(): Promise<{ items: { id: string; text: string }[] }>
}

export const Vault = registerPlugin<VaultPlugin>('Vault')

const VERSION = 1

interface Saved {
  round: Round
  ops: ScoreOp[]
}

function serialize(saved: Saved): string {
  return JSON.stringify({ v: VERSION, ...saved })
}

/** Null for a file this build can't read; such files are left where they are. */
function parseSaved(id: string, text: string): Saved | null {
  try {
    const raw = JSON.parse(text) as { v?: unknown; round?: Round; ops?: unknown }
    const { round } = raw
    if (raw.v !== VERSION || !round || round.id !== id || !parseSeed(seedOf(round))) return null
    if (round.status !== 'draft' && round.status !== 'complete') return null
    const numbers = round.holes.map((h) => h.holeNumber)
    const ops = (Array.isArray(raw.ops) ? raw.ops : [])
      .map((o) => parseOp(o, id, numbers))
      .filter((o): o is ScoreOp => o !== null)
    return { round, ops }
  } catch {
    return null
  }
}

/** The stored round, or null when it is absent or deleted. */
function readSaved(id: string): Promise<Saved | null> {
  return db.transaction('r', db.rounds, db.scoreOps, async () => {
    const round = await db.rounds.get(id)
    return round && !round.deletedAt ? { round, ops: await opsOf(id) } : null
  })
}

/**
 * Put back whatever `saved` has that IndexedDB lacks. A missing round comes back
 * unless it was removed on purpose: deleted (`gone:` marker), or cleared by
 * sign-out, which leaves a sync row naming no account or another one. An evicted
 * database has neither row, so there everything comes back.
 */
async function restore({ round, ops }: Saved): Promise<void> {
  const existing = await db.transaction(
    'rw',
    [db.rounds, db.scoreOps, db.linkState, db.syncState],
    async () => {
      const found = await db.rounds.get(round.id)
      if (found) return found
      if (await db.linkState.get(`gone:${round.id}`)) return null
      const sync = await db.syncState.get('sync')
      const account = round.owner && round.owner !== 'local' ? round.owner : null
      if (account && sync && sync.userId !== account) return null
      await db.rounds.add(round)
      await db.scoreOps.bulkPut(ops)
      return null
    },
  )
  if (!existing || existing.deletedAt) return

  // The database lost its most recent writes but not the round.
  const notesLost =
    round.notes !== existing.notes &&
    round.updatedAt > existing.updatedAt &&
    (round.version ?? 0) >= (existing.version ?? 0)
  if (notesLost) {
    const base = baseBeforeEdit(existing)
    await db.rounds.update(round.id, {
      ...(base && { base }),
      notes: round.notes,
      updatedAt: round.updatedAt,
      dirty: 1,
    })
  }
  const held = new Set((await opsOf(round.id)).map((o) => o.id))
  if (ops.some((o) => !held.has(o.id))) await mergeRounds([{ seed: seedOf(round), ops }])
}

export interface VaultKeeper {
  /** Resolves after the first attempt to put lost rounds back; failures are retried. */
  restored: Promise<void>
  /** Rounds whose latest state is not confirmed on disk. */
  unsaved(): string[]
  /** Resolves when nothing is waiting to be written. */
  settled(): Promise<void>
  stop(): void
}

const RETRY_CAP_MS = 30_000
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

/** Restore, back up what was never vaulted, then follow every change. */
export function startVault(store: VaultPlugin = Vault, wait = sleep): VaultKeeper {
  const dirty = new Set<string>()
  const running = new Map<string, Promise<void>>()
  /** Read from disk but not yet put back. Such a file must not be overwritten. */
  const unrestored = new Map<string, Saved>()
  let loading: Promise<Map<string, string>> | null = null
  let stopped = false

  /** Read the vault once, before anything is written to it. Retried if it fails. */
  function load(): Promise<Map<string, string>> {
    loading ??= store.all().then(
      ({ items }) => {
        const texts = new Map<string, string>()
        for (const { id, text } of items) {
          texts.set(id, text)
          const saved = parseSaved(id, text)
          if (saved) unrestored.set(id, saved)
          else console.warn('Unreadable round in the vault', id)
        }
        return texts
      },
      (err) => {
        loading = null
        throw err
      },
    )
    return loading
  }

  async function restoreOne(id: string): Promise<void> {
    const saved = unrestored.get(id)
    if (!saved) return
    await restore(saved)
    unrestored.delete(id)
  }

  async function write(id: string): Promise<void> {
    await load()
    await restoreOne(id)
    const saved = await readSaved(id)
    if (saved) await store.put({ id, text: serialize(saved) })
    else await store.remove({ id })
  }

  async function drain(id: string): Promise<void> {
    let failures = 0
    while (dirty.has(id) && !stopped) {
      dirty.delete(id)
      try {
        await write(id)
        failures = 0
      } catch (err) {
        console.error('Failed to copy a round to the vault', err)
        dirty.add(id)
        await wait(Math.min(RETRY_CAP_MS, 500 * 2 ** failures++))
      }
    }
    running.delete(id)
  }

  function touch(id: string): void {
    dirty.add(id)
    if (!running.has(id)) running.set(id, drain(id))
  }

  async function restoreAll(): Promise<void> {
    await load()
    for (const id of [...unrestored.keys()]) {
      try {
        await restoreOne(id)
      } catch (err) {
        console.error('Failed to restore a round from the vault', err)
        touch(id) // retries the restore before it writes
      }
    }
  }

  /** Copy rounds the vault has never seen or has an old copy of, and drop removed ones. */
  async function catchUp(): Promise<void> {
    const texts = await load()
    const stored = await db.rounds.toCollection().primaryKeys()
    for (const id of new Set([...stored, ...texts.keys()])) {
      const text = texts.get(id)
      const saved = await readSaved(id)
      if (saved ? serialize(saved) !== text : text !== undefined && parseSaved(id, text)) touch(id)
    }
  }

  async function launch(reportRestored: () => void): Promise<void> {
    for (let failures = 0; !stopped; failures++) {
      try {
        await restoreAll()
        reportRestored()
        return await catchUp()
      } catch (err) {
        console.error('The vault could not be read', err)
        reportRestored()
        await wait(Math.min(RETRY_CAP_MS, 500 * 2 ** failures))
      }
    }
  }

  const unhook = onRoundStored(touch)
  let launching: Promise<void> = Promise.resolve()
  const restored = new Promise<void>((done) => {
    launching = launch(done)
  })
  return {
    restored,
    unsaved: () => [...new Set([...dirty, ...running.keys()])],
    settled: async () => {
      await launching
      while (running.size > 0) await Promise.all(running.values())
    },
    stop: () => {
      stopped = true
      unhook()
    },
  }
}
