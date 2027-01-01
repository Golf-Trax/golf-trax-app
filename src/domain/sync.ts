/**
 * Pure reconciliation logic for Phase 2 sync (PHASE2.md §6, §11).
 *
 * This is the correctness core of the phase and, per §9, is deliberately free
 * of any Dexie/IndexedDB/network dependency so the last-write-wins, delete-wins,
 * tombstone, compare-and-clear, and cursor-staleness rules can be unit-tested in
 * isolation. The Dexie-facing sync engine (client) and the Azure Functions
 * endpoints (server) both compose these decisions; the server carries a parallel
 * JS port of {@link decidePush} / {@link isCursorStale}.
 *
 * Terminology:
 *  - **version** — a monotonic integer the *server* stamps on every accepted
 *    write. It, not the client wall-clock (`updatedAt`), decides the LWW winner
 *    (§11.1). A never-synced record has no version (treated as 0).
 *  - **base version** — the version a client last saw for a record; the server
 *    accepts a normal edit only if the base still matches the stored version
 *    (optimistic concurrency).
 *  - **tombstone** — a soft-deleted record (`deletedAt` set). Delete wins over a
 *    concurrent edit at the same-or-older base (§11.2) and is never resurrected.
 */
import type { HoleEntry, Round, ServerCard } from '@/db/types'
import { computeTotals, deriveGir } from './round'
import { cardOf } from './serverCard'
import {
  MAX_T,
  applyOps,
  headsOf,
  holeValue,
  mergeOps,
  parseOp,
  winnerOf,
  type ScoreOp,
} from './scoreOps'
import { asCopy, asRestoredCopy, contentKey, sameContent, sameCourse } from './restore'

/** Tombstones are retained 90 days, then GC'd; older cursors force a full resync (§11.3). */
export const TOMBSTONE_TTL_DAYS = 90
const MS_PER_DAY = 86_400_000

/** Max records per push/pull request; larger sets page (§11.8). */
export const SYNC_PAGE_LIMIT = 100

/** A round as it travels over the wire — local-only bookkeeping stripped. */
export type SyncRound = Omit<Round, 'dirty' | 'owner' | 'restored' | 'refused' | 'sent' | 'base'>

/** The minimal server-owned facts a reconciliation decision needs. */
export interface Versioned {
  version?: number
  deletedAt?: string
}

/** Missing/NaN version means "never synced" → sorts below any real version. */
export function versionOf(r: Versioned | null | undefined): number {
  return r && Number.isFinite(r.version) ? (r.version as number) : 0
}

/**
 * Whether this device holds something of the round the server doesn't: an edit not
 * yet pushed, or that it refused, or the whole round, if it never stored it.
 * Ownership says nothing about this (§11.5).
 */
export function hasUnsaved(r: Round): boolean {
  return r.dirty === 1 || r.refused === 1 || versionOf(r) === 0
}

function isTombstone(r: Versioned | null | undefined): boolean {
  return !!(r && r.deletedAt)
}

// --- What the server last had ---------------------------------------------

/**
 * The base a merge may trust, or undefined. After an unanswered push the server
 * may hold our write; if it has been written more than once since, someone may
 * have built on that write, and the base says nothing about what they changed.
 */
function baseFor(local: Round, remote: SyncRound): ServerCard | undefined {
  const { base } = local
  if (!base?.unsure) return base
  return versionOf(remote) > versionOf(local) + 1 ? undefined : base
}

// --- Server: accept/reject a pushed write --------------------------------

export interface PushResult {
  /** Whether the server stores the incoming write. */
  accepted: boolean
  /** Version the server would stamp on accept; the current stored version otherwise. */
  version: number
  /** Whether the resulting stored doc is a tombstone. */
  deleted: boolean
}

/**
 * Server-authoritative LWW decision for one pushed round (PHASE2.md §6.2, §11.2).
 * `incoming.version` is the client's *base* version; `stored` is the current
 * server doc (or null if the server has never seen this id).
 *
 * Rules:
 *  - New id → accept as version 1.
 *  - Delete (tombstone) → **delete wins**: accept over a same-or-older
 *    non-tombstone; re-deleting an existing tombstone is an idempotent no-op
 *    (no version bump, so lost-ack retries converge — §11.4/§11.9).
 *  - Normal edit → accept only if base === stored version (optimistic
 *    concurrency); an edit can never resurrect a tombstone; a stale base is
 *    rejected so the client pulls and re-applies.
 */
export function decidePush(incoming: Versioned, stored: Versioned | null): PushResult {
  const incomingDeleted = isTombstone(incoming)
  if (!stored) {
    // First time the server sees this id (an edit, or a tombstone for a round
    // the server never had — recorded so it still propagates/GCs).
    return { accepted: true, version: 1, deleted: incomingDeleted }
  }

  const storedV = versionOf(stored)
  const storedDeleted = isTombstone(stored)
  const base = versionOf(incoming)

  if (incomingDeleted) {
    if (storedDeleted) {
      // Idempotent re-delete (e.g. a lost-ack retry): keep the version steady.
      return { accepted: true, version: storedV, deleted: true }
    }
    // Delete wins over a same-or-older edit; never resurrected later (§11.2).
    if (base <= storedV) return { accepted: true, version: storedV + 1, deleted: true }
    // Client claims a base ahead of the server — an anomaly; reject.
    return { accepted: false, version: storedV, deleted: false }
  }

  // Incoming is a normal edit.
  if (storedDeleted) {
    // An edit must never un-delete a tombstone (§11.2). Client will pull it.
    return { accepted: false, version: storedV, deleted: true }
  }
  if (base === storedV) return { accepted: true, version: storedV + 1, deleted: false }
  // Stale base — a newer version exists server-side; reject → client pulls.
  return { accepted: false, version: storedV, deleted: false }
}

// --- Client: apply a pulled record to the local store --------------------

/**
 * What `Round.sent` records of a pushed copy. The time alone does not identify
 * it: a restore elsewhere can add a note to the same round without changing it.
 */
export function sentMark(round: Round): string {
  return `${round.updatedAt}\n${contentKey(round)}`
}

/** Whether `remote` is a copy this device sent itself. */
function isOwnWrite(local: Round, remote: Round): boolean {
  const mark = sentMark(remote)
  // A bare time is what rows written before `sentMark` hold.
  return !!local.sent?.some((s) => s === mark || s === remote.updatedAt)
}

export interface ApplyResult {
  /** The round the local store should hold. */
  round: Round
  /** Whether this differs from the local record (i.e. a write is needed). */
  changed: boolean
  /**
   * A local edit that would otherwise have been lost, re-made under a new id.
   * The caller stores it too.
   */
  revived?: Round
}

/**
 * Reconcile a pulled remote round against the local copy (PHASE2.md §6.1, §11.2).
 * Higher server version wins the round's id. At equal version a tombstone wins
 * over a live local edit; otherwise the local record is kept, preserving any
 * pending edit.
 *
 * Winning the id never destroys an edit the server does not have. A local copy
 * that is unpushed (`dirty`, `refused`, or `owner = 'local'`) and
 * differs from the remote one is returned as `revived`: a copy under a new id.
 * That covers both a concurrent edit elsewhere and a delete elsewhere. Three
 * cases need no copy: the remote copy is our own write whose reply was lost; the
 * local change is a delete (which is kept); or a restored backup is simply older
 * than the server's copy.
 *
 * A remote-won record is stamped `owner = accountId` (so the logout rule §11.5
 * can later clear it) and `dirty = 0` (it now matches the server).
 */
export function applyPull(local: Round | null, remote: SyncRound, accountId: string): ApplyResult {
  const applied = (): Round => {
    const next: Round = { ...(remote as Round), owner: accountId, dirty: 0 }
    // A hand-entered course can be numbered differently here: keep our number.
    if (local && sameCourse(local, next)) next.courseId = local.courseId
    return next
  }
  if (!local) return { round: applied(), changed: true }

  // A copy belonging to another account stays with that account.
  const owner = local.owner && local.owner !== 'local' ? local.owner : accountId
  const copy = (): Round => {
    const c: Round = { ...asCopy(local), owner }
    delete c.restored
    return c
  }

  if (local.restored && !local.deletedAt && isTombstone(remote)) {
    return { round: applied(), changed: true, revived: { ...asRestoredCopy(local), owner } }
  }

  const lv = versionOf(local)
  const rv = versionOf(remote)
  // A version no higher, yet written later, means the server forgot the round
  // (its tombstone expired) and took it as new, counting from 1 again. That copy
  // is the current one; without this the local one could never sync again.
  const recreated =
    rv <= lv && (remote.serverUpdatedAt ?? '') > (local.serverUpdatedAt ?? remote.serverUpdatedAt ?? '')
  if (rv < lv && !recreated) return { round: local, changed: false }
  // Equal version: delete wins over a live local edit (§11.2), else keep local
  // (identical content, or a pending dirty edit awaiting its next push).
  if (rv === lv && !recreated && !(isTombstone(remote) && !isTombstone(local))) {
    return { round: local, changed: false }
  }

  // An unpushed delete is not undone by an edit made elsewhere (§11.2); rebase
  // it so the next push is accepted.
  if (isTombstone(local)) {
    return local.dirty === 1 && !isTombstone(remote)
      ? { round: { ...local, version: rv }, changed: true }
      : { round: applied(), changed: true }
  }

  const unpushed = local.dirty === 1 || local.owner === 'local' || local.refused === 1
  if (!unpushed) return { round: applied(), changed: true }

  // Our own earlier write coming back: the local copy is simply newer.
  if (!isTombstone(remote) && isOwnWrite(local, remote as Round)) {
    const base = cardOf(remote)
    return { round: { ...local, version: rv, owner, dirty: 1, base }, changed: true }
  }
  if (sameContent(local, remote as Round)) return { round: applied(), changed: true }

  // A restored backup older than the server's copy yields to it (§11.13). Not a
  // copy id (`~N`) with no server history: another device can have made a
  // different copy under the same id, so the remote one need not be a later
  // version of this one.
  if (local.restored && !isUnsentCopy(local) && remote.updatedAt >= local.updatedAt) {
    if (remote.notes !== undefined || local.notes === undefined) {
      return { round: applied(), changed: true }
    }
    const round: Round = { ...applied(), notes: local.notes, dirty: 1, base: cardOf(remote) }
    return { round, changed: true }
  }

  return { round: applied(), changed: true, revived: copy() }
}

/**
 * The op author standing for "another device, by way of the cloud". Shaped like
 * any phone's id so that every watch app, including ones already installed,
 * accepts the op.
 */
export const CLOUD_DEVICE = 'p-c10d0000'

/**
 * Whether a pulled round must be merged with the local one ({@link mergePull})
 * rather than replace it: it is newer, both are live, and the local one has
 * edits the server never took. The caller also requires a score log or a base;
 * without either there is no telling an edit from an old value, and {@link applyPull} decides,
 * keeping the local edit as a copy. It also decides for an untouched restored
 * backup, for our own write coming back, for cards that already agree, and for a
 * conflict copy (`~N`) the server never had, whose id another device may have
 * given to an unrelated round.
 */
export function needsMerge(local: Round | null, remote: SyncRound): local is Round {
  return (
    local !== null &&
    (local.dirty === 1 || local.refused === 1) &&
    !local.restored &&
    !isTombstone(local) &&
    !isTombstone(remote) &&
    !isUnsentCopy(local) &&
    versionOf(remote) > versionOf(local) &&
    !isOwnWrite(local, remote as Round) &&
    !sameContent(local, remote as Round)
  )
}

function isUnsentCopy(r: Round): boolean {
  return versionOf(r) === 0 && /~\d+$/.test(r.id)
}

const MERGED_FIELDS = ['score', 'putts', 'fairway'] as const
type MergedField = (typeof MERGED_FIELDS)[number]

/**
 * 16 hex digits, as every op id is, the same on every run. The value is in it
 * too, because a recreated account starts counting versions from 1 again.
 */
function cloudOpId(version: number, hole: number, field: number, value: number | null): string {
  const hex = (n: number, width: number) => n.toString(16).padStart(width, '0').slice(-width)
  return `c1d${hex(version, 8)}${hex(hole, 2)}${hex(field, 1)}${hex(value ?? 255, 2)}`
}

/**
 * The op saying the cloud has `value`, replacing the heads `over`, or null if no
 * op can carry it. The same pull gives the same op; a value that comes back after
 * being replaced needs a new id, or the log would not take it.
 */
function cloudOp(
  ops: ScoreOp[],
  round: Pick<Round, 'id' | 'holes'>,
  remote: SyncRound,
  hole: number,
  field: MergedField,
  value: number | null,
  over: ScoreOp[],
): ScoreOp | null {
  const edited = Date.parse(remote.updatedAt)
  const clock = Number.isFinite(edited) ? Math.min(MAX_T, Math.max(0, Math.floor(edited))) : 0
  // One that replaces others must also show, whatever their clocks said.
  const t = Math.min(MAX_T, over.reduce((max, o) => Math.max(max, o.t + 1), clock))
  const i = MERGED_FIELDS.indexOf(field)
  let version = versionOf(remote)
  let id = cloudOpId(version, hole, i, value)
  while (ops.some((o) => o.id === id)) id = cloudOpId((version += 2 ** 24), hole, i, value)
  return parseOp(
    { id, round: round.id, hole, field, value, t, device: CLOUD_DEVICE, over: over.map((o) => o.id) },
    round.id,
    round.holes.map((h) => h.holeNumber),
  )
}

/** The heads a newer cloud value replaces: those showing what the card showed. */
function shownHeads(ops: ScoreOp[], hole: number, field: MergedField): ScoreOp[] {
  const heads = headsOf(ops, hole, field)
  return heads.filter((o) => o.value === heads[0].value)
}

/**
 * Ops bringing a log up to a card taken whole from the cloud. Without them the
 * log lags the card, and {@link explainRound} would later record the cloud's
 * value as this phone's own, newer than anything entered elsewhere since. A
 * disputed value the cloud never saw stays disputed.
 */
export function followCard(ops: ScoreOp[], round: Round, remote: SyncRound): ScoreOp[] {
  const added: ScoreOp[] = []
  for (const h of round.holes) {
    for (const field of MERGED_FIELDS) {
      const value = holeValue(h, field)
      const winner = winnerOf(ops, h.holeNumber, field)
      if (value === (winner ?? null)) continue
      const over = shownHeads(ops, h.holeNumber, field)
      const op = cloudOp(ops, round, remote, h.holeNumber, field, value, over)
      if (op) added.push(op)
    }
  }
  return added
}

function withValue(h: HoleEntry, field: MergedField, value: number | null): void {
  if (field === 'fairway') h.fairwayHit = value === null ? undefined : value === 1
  else h[field] = value ?? undefined
}

/** The note both ends up with, and whether this device's must be kept elsewhere. */
function mergeNotes(
  local: Round,
  remote: SyncRound,
  base: ServerCard | undefined,
): { notes: string | undefined; keepNote: boolean } {
  const mine = local.notes || undefined
  const theirs = remote.notes || undefined
  if (base) {
    const was = base.notes || undefined
    if (theirs === was) return { notes: mine, keepNote: false }
    if (mine === was || mine === theirs) return { notes: theirs, keepNote: false }
  }
  // Both changed it, or there is no telling: neither note is lost.
  if (!theirs) return { notes: mine, keepNote: false }
  return { notes: theirs, keepNote: !!mine && mine !== theirs }
}

/**
 * Merge a newer cloud round into a local one with unsent edits, score by score,
 * so that neither side's are lost (docs/MOBILE.md §4). `ops` is the local log and
 * must already explain the local card. Each value is compared with `local.base`,
 * what the server last had:
 *
 *  - only the cloud changed it: the cloud's is taken, replacing what was shown;
 *  - only this device changed it: the local one stays;
 *  - both did, differently: the cloud's joins the log as an op that replaces
 *    nothing, the usual merge picks the winner, and the player sees both.
 *
 * With no base to go by, two different scores are both kept, and a value only
 * one side has is kept too.
 *
 * The result has the cloud's version, so that it can be pushed, and stays dirty.
 * Everything but the scores and note is the cloud's, as in {@link applyPull}.
 * `keepNote` asks the caller to keep this device's note, which could not go on
 * the round.
 *
 * Client only: `api/src/sync-core.js` has no counterpart, as the server neither
 * applies pulls nor sees ops. It ports only `decidePush` and the cursor rules.
 */
export function mergePull(
  local: Round,
  ops: ScoreOp[],
  remote: SyncRound,
  accountId: string,
): { round: Round; added: ScoreOp[]; keepNote: boolean } {
  const base = baseFor(local, remote)
  const added: ScoreOp[] = []
  const holes = local.holes.map((mine) => {
    const theirs = remote.holes.find((h) => h.holeNumber === mine.holeNumber)
    if (!theirs) return mine
    const was = base?.holes.find((h) => h.holeNumber === mine.holeNumber)
    const next = { ...mine }
    for (const field of MERGED_FIELDS) {
      const value = holeValue(theirs, field)
      const shown = holeValue(mine, field)
      const before = was ? holeValue(was, field) : undefined
      if (value === shown || value === before) continue
      const hole = mine.holeNumber
      const onlyTheirs = before !== undefined && shown === before
      if (before === undefined) {
        // A blank may never have had a value: only a real entry argues with one.
        if (value === null) continue
        if (shown === null && winnerOf(ops, hole, field) === undefined) {
          withValue(next, field, value)
        }
      }
      const over = onlyTheirs ? shownHeads(ops, hole, field) : []
      const op = cloudOp(ops, local, remote, hole, field, value, over)
      if (op) added.push(op)
      // A value no op can carry (an old import): better on the card than lost.
      if (!op && (onlyTheirs || shown === null)) withValue(next, field, value)
    }
    next.gir = deriveGir(next.par, next.score, next.putts)
    return next
  })
  const totals = computeTotals(holes)
  const { notes, keepNote } = mergeNotes(local, remote, base)
  const round: Round = {
    ...(remote as Round),
    holes,
    totalScore: totals.totalScore,
    totalPar: totals.totalPar,
    notes,
    updatedAt: local.updatedAt > remote.updatedAt ? local.updatedAt : remote.updatedAt,
    owner: accountId,
    dirty: 1,
    base: cardOf(remote),
  }
  if (notes === undefined) delete round.notes
  // A hand-entered course can be numbered differently here: keep our number.
  if (sameCourse(local, round)) round.courseId = local.courseId
  return { round: applyOps(round, mergeOps(ops, added), added), added, keepNote }
}

// --- Client: apply a push ack --------------------------------------------

/** The server's per-record response to a push (PHASE2.md §6.2). */
export interface PushAck {
  id: string
  accepted: boolean
  version: number
  serverUpdatedAt?: string
}

/**
 * Fold a push ack back into the local round (PHASE2.md §11.4, §6.4).
 *
 * On **accept**, the round is adopted into the account (`owner = accountId`,
 * §6.4) and the server `version`/`serverUpdatedAt` are recorded. `dirty` is
 * cleared **only if** the local round is unchanged since it was pushed
 * (compare-and-clear): a mid-flight edit — a new `updatedAt`, or a delete
 * flipping `deletedAt` — keeps `dirty` so the edit is pushed next round, while
 * still recording the new base version so that next push isn't stale.
 *
 * On **reject** (stale base / delete-blocked), returns null: leave the round
 * dirty for the subsequent pull to reconcile.
 *
 * @param pushedSnapshot the round as it was at push time
 * @param current        the round as it is now (may have changed mid-flight)
 * @param ack            the server response
 * @param accountId      the syncing user id (adopts the round on accept)
 */
export function reconcilePushAck(
  pushedSnapshot: Pick<Round, 'updatedAt' | 'deletedAt'> & Partial<Pick<Round, 'holes' | 'notes'>>,
  current: Round | null,
  ack: PushAck,
  accountId: string,
): Round | null {
  if (!ack.accepted || !current) return null
  const unchanged =
    current.updatedAt === pushedSnapshot.updatedAt && current.deletedAt === pushedSnapshot.deletedAt
  const next: Round = {
    ...current,
    owner: accountId,
    version: ack.version,
    serverUpdatedAt: ack.serverUpdatedAt,
  }
  // The server holds it now, so any later delete is a deliberate one.
  delete next.restored
  delete next.refused
  delete next.sent
  if (unchanged) next.dirty = 0
  // Edited while in flight: what was sent is what the server now has.
  const { holes, notes } = pushedSnapshot
  if (!unchanged && holes) next.base = cardOf({ holes, notes })
  else delete next.base
  return next
}

/**
 * Fold a "structurally invalid, not stored" push result into the local round, so
 * it stops being re-pushed every cycle without ever being lost.
 *
 * The device now holds the only copy of this state, so the round is marked
 * `refused`: sign-out (§11.5) treats it as unsynced and a full resync (§11.3)
 * leaves it. It stays the account's, so another account never receives it, and
 * is offered again at its next sign-in. Returns null when the round changed
 * mid-flight — it stays dirty so the newer edit gets its own verdict.
 */
export function reconcilePushReject(
  pushedSnapshot: Pick<Round, 'updatedAt' | 'deletedAt'>,
  current: Round,
  accountId: string,
): Round | null {
  const unchanged =
    current.updatedAt === pushedSnapshot.updatedAt && current.deletedAt === pushedSnapshot.deletedAt
  return unchanged ? { ...current, owner: accountId, dirty: 0, refused: 1 } : null
}

// --- Selection & payload helpers -----------------------------------------

/**
 * The rounds a client should push: completed and dirty (PHASE2.md §11.11 —
 * drafts never sync). Tombstones of completed rounds are included (they carry
 * `status: 'complete'`). With `accountId`, another account's rounds are left
 * alone: a session that expired without sign-out leaves them on the device, and
 * they must not be uploaded into whoever signs in next. The caller pages these
 * at {@link SYNC_PAGE_LIMIT}.
 */
export function pushableRounds(rounds: Round[], accountId?: string): Round[] {
  return rounds.filter(
    (r) =>
      r.dirty === 1 &&
      r.status === 'complete' &&
      (!accountId || !r.owner || r.owner === 'local' || r.owner === accountId),
  )
}

/** Strip local-only bookkeeping before sending a round to the server (§5.2). */
export function toSyncPayload(round: Round): SyncRound {
  // Copy and drop local-only fields; `version` is kept as the CAS base, which
  // the server reads then re-stamps (§11.7).
  const copy: Partial<Round> = { ...round }
  delete copy.dirty
  delete copy.owner
  delete copy.restored
  delete copy.refused
  delete copy.sent
  delete copy.base
  return copy as SyncRound
}

// --- Cursor / tombstone lifetime (server) --------------------------------

/**
 * Whether a device is too stale to trust a delta and must full-resync
 * (PHASE2.md §11.3). A device last up to date before the tombstone TTL may have missed a
 * delete that has since been GC'd, so the client would re-push the round as
 * alive; a full resync closes that.
 *
 * @param sinceMs when the device last completed a pull, in ms since epoch — NOT
 *   the cursor, which is only as recent as the newest round
 * @param nowMs   current time, in ms since epoch
 */
export function isCursorStale(sinceMs: number, nowMs: number, ttlDays = TOMBSTONE_TTL_DAYS): boolean {
  if (!Number.isFinite(sinceMs) || sinceMs <= 0) return false
  return nowMs - sinceMs > ttlDays * MS_PER_DAY
}

/**
 * The per-item Cosmos `ttl` (seconds) a tombstone should carry so it GCs
 * `ttlDays` after `deletedAt` (PHASE2.md §5.1, §11.3). Never returns below 1s
 * (0/negative would mean "no expiry" in Cosmos, which we must not do here).
 */
export function tombstoneTtlSeconds(
  deletedAt: string,
  nowMs: number,
  ttlDays = TOMBSTONE_TTL_DAYS,
): number {
  const deletedMs = Date.parse(deletedAt)
  const expiryMs = (Number.isFinite(deletedMs) ? deletedMs : nowMs) + ttlDays * MS_PER_DAY
  return Math.max(1, Math.ceil((expiryMs - nowMs) / 1000))
}
