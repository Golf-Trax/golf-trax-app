/**
 * The only writer of hole scores. Every path — keypad, one-tap grid, scorecard
 * edit, watch — goes through a transaction here that stores the ops and the card
 * they produce together, reading the card fresh so that two writers can never
 * overwrite each other's holes (docs/MOBILE.md).
 */
import { accountReady, accountSettled, newRoundOwner } from './accountRepo'
import Dexie from 'dexie'
import { db } from './db'
import { isAccountOwned, isShown, isShownTo, viewerId, viewerReady, VIEWER_TABLES } from './visibleRounds'
import type { HoleEntry, Round } from './types'
import type { HolePatch } from '@/domain/round'
import { asCopy, sameContent } from '@/domain/restore'
import {
  applyOps,
  enterScore,
  explainRound,
  finishRound,
  mergeOps,
  parseOp,
  type OpContext,
  type ScoreEntry,
  type ScoreOp,
} from '@/domain/scoreOps'
import {
  applyPull,
  followCard,
  hasUnsaved,
  mergePull,
  needsMerge,
  type SyncRound,
} from '@/domain/sync'
import { baseBeforeEdit } from '@/domain/serverCard'
import {
  GONE_WINDOW_MS,
  LINK_VERSION,
  isLive,
  parseMessage,
  roundFromSeed,
  seedOf,
  type LinkRound,
  type PhoneMessage,
} from '@/domain/watchLink'

export interface ScoredRound {
  round: Round
  ops: ScoreOp[]
}

type Listener = (roundId: string) => void
const listeners = new Set<Listener>()

/** Told after any committed change to a round's scores, whatever caused it. */
export function onScoresChanged(fn: Listener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Call only after the transaction has committed. */
export function notifyScoresChanged(roundId: string): void {
  // A listener reads for itself, not as part of whatever the writer is doing.
  for (const fn of listeners) Dexie.ignoreTransaction(() => fn(roundId))
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** Requires `linkState` in the surrounding transaction, if there is one. */
async function opContext(now: number): Promise<OpContext> {
  let row = await db.linkState.get('device')
  if (!row) {
    row = { id: 'device', value: `p-${randomHex(4)}`, at: now }
    await db.linkState.put(row)
  }
  return { device: row.value, now, newId: () => randomHex(8) }
}

/** For any stored round, whoever's it is. Screens use `getRoundOps`. */
export function opsOf(roundId: string): Promise<ScoreOp[]> {
  return db.scoreOps.where('round').equals(roundId).toArray()
}

async function transact<T>(fn: () => Promise<T>): Promise<T> {
  // No wait once it is ready: writes then start in the order they were made.
  if (!accountSettled()) await viewerReady()
  return db.transaction('rw', [...VIEWER_TABLES, db.scoreOps], fn)
}

/** Load a round with its log, first explaining any scores the log lacks (§4). */
async function loadExplained(id: string, ctx: OpContext): Promise<ScoredRound | null> {
  const round = await db.rounds.get(id)
  if (!round) return null
  const held = await opsOf(id)
  const added = explainRound(round, held, ctx)
  if (added.length) await db.scoreOps.bulkPut(added)
  return { round, ops: mergeOps(held, added) }
}

/** Inside a transaction: store `fresh` and the card it makes. */
async function commit({ round, ops }: ScoredRound, fresh: ScoreOp[], now: number): Promise<ScoredRound> {
  if (fresh.length === 0) return { round, ops }
  const all = mergeOps(ops, fresh)
  await db.scoreOps.bulkPut(fresh)
  let next = applyOps(round, all, fresh)
  if (next !== round) {
    const base = baseBeforeEdit(round)
    next = { ...next, updatedAt: new Date(now).toISOString(), dirty: 1 }
    if (base) next.base = base
    // Edited by the golfer, so no longer just what a backup held.
    delete next.restored
    // Saved while signed in: it is that account's even before it can be pushed,
    // so sign-out warns about it and the next account never receives it.
    if (round.status === 'draft' && next.status === 'complete' && !isAccountOwned(next)) {
      next.owner = await newRoundOwner()
    }
    await db.rounds.put(next)
  }
  return { round: next, ops: all }
}

/** Inside a transaction: record one tap on `holeNumber` of a loaded round. */
async function enterOn(
  held: ScoredRound,
  holeNumber: number,
  entry: ScoreEntry,
  ctx: OpContext,
  now: number,
): Promise<ScoredRound> {
  const { id, holes } = held.round
  const fresh = enterScore(held.ops, id, holeNumber, entry, ctx)
  const numbers = holes.map((h) => h.holeNumber)
  if (fresh.some((o) => !parseOp(o, id, numbers))) throw new Error('Score out of range')
  return commit(held, fresh, now)
}

/** Inside a transaction: a round this person may score. */
async function loadOpen(id: string, ctx: OpContext): Promise<ScoredRound> {
  const held = await loadExplained(id, ctx)
  if (!held || held.round.deletedAt || !(await isShown(held.round))) throw new Error('Round not found')
  return held
}

/** Record one tap. Resolves once it is on disk. */
export async function enterHoleScore(
  roundId: string,
  holeNumber: number,
  entry: ScoreEntry,
  now = Date.now(),
): Promise<ScoredRound> {
  const result = await transact(async () => {
    const ctx = await opContext(now)
    return enterOn(await loadOpen(roundId, ctx), holeNumber, entry, ctx, now)
  })
  notifyScoresChanged(roundId)
  return result
}

/** Record several edits in order, all or none. Holes are addressed by position. */
export async function enterHolePatches(
  roundId: string,
  patches: HolePatch[],
  now = Date.now(),
): Promise<void> {
  await transact(async () => {
    const ctx = await opContext(now)
    let held = await loadOpen(roundId, ctx)
    for (const { index, patch } of patches) {
      const hole = held.round.holes[index]
      if (!hole) throw new Error('Hole not found')
      held = await enterOn(held, hole.holeNumber, entryFromPatch(patch), ctx, now)
    }
  })
  notifyScoresChanged(roundId)
}

/** Mark a round finished. */
export async function finishScoredRound(roundId: string, now = Date.now()): Promise<ScoredRound> {
  const result = await transact(async () => {
    const ctx = await opContext(now)
    const held = await loadExplained(roundId, ctx)
    if (!held || !(await isShown(held.round))) throw new Error('Round not found')
    return commit(held, finishRound(held.ops, roundId, ctx), now)
  })
  notifyScoresChanged(roundId)
  return result
}

/** The HoleEntry-shaped patches the UI speaks, as an entry. */
export function entryFromPatch(patch: Partial<HoleEntry>): ScoreEntry {
  const entry: ScoreEntry = {}
  if ('score' in patch) entry.score = patch.score ?? null
  if ('putts' in patch) entry.putts = patch.putts ?? null
  if ('fairwayHit' in patch) {
    entry.fairway = patch.fairwayHit === undefined ? null : patch.fairwayHit ? 1 : 0
  }
  return entry
}

/**
 * Everything the watch should know, as the latest-value message (§5). Finished
 * rounds in `alsoList` are included however old they are. A round waiting here for
 * another account is neither listed nor called gone: its owner's watch may hold
 * scores for it.
 */
export async function buildPhoneMessage(
  activeId: string | null,
  now = Date.now(),
  alsoList: ReadonlySet<string> = new Set(),
): Promise<PhoneMessage> {
  return transact(async () => {
    const ctx = await opContext(now)
    const stored = await db.rounds.toArray()
    const kept = new Set(stored.filter((r) => !r.deletedAt).map((r) => r.id))
    const viewer = await viewerId()
    const live = stored
      .filter((r) => isShownTo(viewer, r))
      .filter((r) => isLive(r, now) || (r.status === 'complete' && !r.deletedAt && alsoList.has(r.id)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const rounds: LinkRound[] = []
    for (const r of live) {
      const held = await loadExplained(r.id, ctx)
      if (held) rounds.push({ seed: seedOf(held.round), ops: held.ops })
    }
    const removed = await db.linkState.where('id').startsWith('gone:').toArray()
    const drafts = live.filter((r) => r.status === 'draft')
    const active = drafts.find((r) => r.id === activeId) ?? drafts[0]
    return {
      v: LINK_VERSION,
      kind: 'phone',
      device: ctx.device,
      sentAt: now,
      active: active?.id ?? null,
      rounds,
      // A deleted round that came back (re-pulled, restored) is not gone; one
      // deleted on another phone is.
      gone: [
        ...new Set([
          ...removed.filter((g) => now - g.at < GONE_WINDOW_MS).map((g) => g.value),
          ...stored
            .filter((r) => r.deletedAt && now - Date.parse(r.deletedAt) < GONE_WINDOW_MS)
            .map((r) => r.id),
        ]),
      ].filter((id) => !kept.has(id)),
    }
  })
}

export interface ReceiveResult {
  /** Rounds whose stored scores or log changed. */
  changed: string[]
  /** Rounds this message finished. */
  finished: string[]
}

/**
 * Merge logs into the store, creating rounds this phone doesn't know. Scores for a
 * round waiting here for another account are kept for them.
 */
export async function mergeRounds(rounds: LinkRound[], now = Date.now()): Promise<ReceiveResult> {
  const out: ReceiveResult = { changed: [], finished: [] }
  await accountReady()
  await transact(async () => {
    const ctx = await opContext(now)
    const owner = await newRoundOwner()
    for (const { seed, ops } of rounds) {
      if (!(await db.rounds.get(seed.id))) {
        if (await db.linkState.get(`gone:${seed.id}`)) continue
        const cleared = await db.linkState.get(`cleared:${seed.id}`)
        if (cleared && cleared.value !== owner) continue
        if (cleared) await db.linkState.delete(cleared.id)
        await db.rounds.add({ ...roundFromSeed(seed, new Date(now).toISOString()), owner })
        out.changed.push(seed.id)
      }
      const held = await loadExplained(seed.id, ctx)
      if (!held || held.round.deletedAt) continue
      const ids = new Set(held.ops.map((o) => o.id))
      const numbers = held.round.holes.map((h) => h.holeNumber)
      const fresh = ops.filter((o) => !ids.has(o.id) && parseOp(o, seed.id, numbers))
      if (fresh.length === 0) continue
      const next = await commit(held, fresh, now)
      if (!out.changed.includes(seed.id)) out.changed.push(seed.id)
      if (held.round.status === 'draft' && next.round.status === 'complete') {
        out.finished.push(seed.id)
      }
    }
  })
  for (const id of out.changed) notifyScoresChanged(id)
  return out
}

/**
 * Take in a message from the watch. Once this resolves everything in it is on
 * disk and the native layer may delete its copy.
 */
export async function receiveWatchMessage(text: string, now = Date.now()): Promise<ReceiveResult> {
  const message = parseMessage(text)
  if (message === 'newer') {
    await accountReady()
    const owner = await newRoundOwner()
    await db.linkState.put({ id: `inbox:${randomHex(8)}`, value: text, at: now, owner })
    return { changed: [], finished: [] }
  }
  if (!message || message.kind !== 'watch') return { changed: [], finished: [] }
  return mergeRounds(message.rounds, now)
}

/** After an app update: read any messages an older build had to put aside. */
export async function retryKeptMessages(now = Date.now()): Promise<void> {
  await accountReady()
  const owner = await newRoundOwner()
  const kept = await db.linkState.where('id').startsWith('inbox:').toArray()
  for (const row of kept) {
    // From before this person signed in: not theirs to have. It waits.
    if (row.owner && row.owner !== 'local' && row.owner !== owner) continue
    if (parseMessage(row.value) === 'newer') continue
    await receiveWatchMessage(row.value, now)
    await db.linkState.delete(row.id)
  }
}

/** Forget a round's log and remember it was deleted, so a watch can't revive it. */
export async function forgetScores(roundId: string, now = Date.now()): Promise<void> {
  await db.scoreOps.where('round').equals(roundId).delete()
  await db.linkState.put({ id: `gone:${roundId}`, value: roundId, at: now })
}

/**
 * Clear a round's log because its owner signed out. Until they are back a watch
 * can't hand it to whoever uses the phone next, but unlike a delete the watch
 * isn't told: it may hold scores this phone never got, and keeps them.
 */
export async function setScoresAside(
  roundId: string,
  owner: string,
  now = Date.now(),
): Promise<void> {
  await db.scoreOps.where('round').equals(roundId).delete()
  await db.linkState.put({ id: `cleared:${roundId}`, value: owner, at: now })
}

/** Store a copy under the first id in its chain that isn't taken by something else. */
async function putRevived(round: Round): Promise<boolean> {
  let candidate = round
  for (;;) {
    const existing = await db.rounds.get(candidate.id)
    if (!existing) break
    if (!existing.deletedAt && sameContent(existing, candidate)) return false // already here
    candidate = asCopy(candidate)
  }
  await db.rounds.put(candidate)
  return true
}

/**
 * Store one round pulled from the cloud. Needs `rounds`, `scoreOps` and
 * `linkState` in the surrounding transaction. Returns true if something here now
 * has to be pushed: merged scores, a rebased edit, or a kept copy. The caller
 * then calls {@link notifyScoresChanged} once the transaction has committed.
 */
export async function storePulledRound(
  remote: SyncRound,
  accountId: string,
  now = Date.now(),
): Promise<boolean> {
  const local = (await db.rounds.get(remote.id)) ?? null
  // Two accounts can have a round with one id, from the same backup. Only one fits
  // here, and the other person's is the only copy of what it holds.
  if (local && isAccountOwned(local) && local.owner !== accountId && hasUnsaved(local)) return false
  await db.linkState.delete(`cleared:${remote.id}`)
  // With neither a log nor a base there is no telling an edit from an old value.
  if (needsMerge(local, remote) && (local.base || (await opsOf(remote.id)).length > 0)) {
    const held = await loadExplained(remote.id, await opContext(now))
    if (held) {
      const { round, added, keepNote } = mergePull(held.round, held.ops, remote, accountId)
      await db.scoreOps.bulkPut(added)
      await db.rounds.put(round)
      // Scores merge one by one; a note can't, so one that lost is kept beside it.
      if (keepNote) {
        await putRevived({ ...asCopy(held.round), owner: accountId })
      }
      return true
    }
  }
  const { round, changed, revived } = applyPull(local, remote, accountId)
  if (changed) {
    await db.rounds.put(round)
    const ops = round.deletedAt ? [] : await opsOf(round.id)
    // The log follows the card, so the watch hears of it too.
    if (ops.length) await db.scoreOps.bulkPut(followCard(ops, round, remote))
  }
  const kept = revived ? await putRevived(revived) : false
  return kept || (changed && round.dirty === 1)
}
