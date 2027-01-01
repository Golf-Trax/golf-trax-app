/**
 * Local persistence types (stored in IndexedDB via Dexie).
 *
 * These are the ONLY source of truth for the MVP — there is no backend, no
 * accounts, and no sync. Round data snapshots the hole details it needs at
 * finalize time so a round remains intact even if the cached course changes.
 */
import type { ApiCourse } from '@/api/types'

export type Gender = 'male' | 'female'
export type RoundLength = 'front9' | 'back9' | '18'
export type RoundStatus = 'draft' | 'complete'

/**
 * A course cached from a GolfCourseAPI response. We keep the raw API shape
 * (spread) plus a little local bookkeeping for the "recently played" carousel.
 */
export interface CachedCourse extends ApiCourse {
  /** ISO timestamp of the last round played here; drives the recents carousel. */
  lastPlayedDate?: string
  /** ISO timestamp of when this course was cached/refreshed. */
  cachedAt: string
  /**
   * True for a course the user entered by hand (Phase 2d) rather than one from
   * GolfCourseAPI. Manual courses carry a negative `id` so they never collide
   * with API ids, and are badged in the UI. Local-only bookkeeping.
   */
  isManual?: boolean
  /**
   * True once this record has been populated from the `/v1/courses/{id}` detail
   * endpoint (tees + coordinates), as opposed to a lean `/v1/search` result.
   * Marks a course "complete" even when the detail record legitimately has no
   * tee boxes, so we don't re-fetch it on every open. Local-only bookkeeping.
   */
  hydrated?: boolean
  /**
   * When each of these accounts last played here (empty if unknown), set aside
   * while somebody else uses the device. Never shown or exported: `courseHistory.ts`.
   */
  heldFor?: Record<string, string>
}

/**
 * A single hole within a round. Par/handicap/yardage are snapshotted from the
 * selected tee box at round-creation time. `holeNumber` is the absolute number
 * on the course (1-18), even for a back-9 round (holes 10-18).
 */
export interface HoleEntry {
  holeNumber: number
  par: number
  handicap: number
  yardage: number
  /** Strokes taken. Required to consider the hole "entered". */
  score?: number
  /** Fairway hit — only meaningful for par 4/5; left undefined for par 3s. */
  fairwayHit?: boolean
  /** Putts — optional manual entry. Enables GIR derivation when present. */
  putts?: number
  /**
   * Greens in regulation, derived when putts are known:
   *   gir = (score - putts) <= (par - 2)
   * Left undefined when putts weren't entered (GIR "not tracked" for that hole).
   */
  gir?: boolean
}

/** The parts of a round two devices can each change: its scores and its note. */
export interface ServerCard {
  holes: Pick<HoleEntry, 'holeNumber' | 'score' | 'putts' | 'fairwayHit'>[]
  notes?: string
  /** A push went unanswered, so the server may since have held something newer. */
  unsure?: 1
}

export interface Round {
  id: string
  courseId: string
  /** Denormalized for history display without a course lookup. */
  courseName: string
  clubName: string
  gender: Gender
  teeName: string
  roundLength: RoundLength
  status: RoundStatus
  /** ISO timestamp — when the round was played/started. */
  date: string
  holes: HoleEntry[]
  notes?: string
  /** Calculated on save; sum of entered hole scores. */
  totalScore?: number
  /** Calculated on save; sum of par across the round's holes. */
  totalPar?: number
  /** ISO timestamp of the last edit (draft auto-save or post-round edit). */
  updatedAt: string

  // --- Phase 2 sync bookkeeping (local-only; never surfaced to the UI as
  // round data — these drive the sync engine). All are optional on the TS type
  // so existing fixtures/constructors need not set them, but the Dexie
  // migration + roundsRepo guarantee they are populated on every persisted row.
  /**
   * Has unsynced local edits. Stored as `0 | 1` (not boolean) because Dexie
   * cannot index booleans; the push query is `where('dirty').equals(1)`.
   */
  dirty?: 0 | 1
  /**
   * The server wouldn't take the last edit, so it is no longer queued (`dirty: 0`)
   * but exists only here, and the golfer is told so. Absent once the server takes
   * the round, or its own newer copy replaces it. Local-only; never sent.
   */
  refused?: 1
  /**
   * Tombstone marker: ISO timestamp of a soft delete. Every read path excludes
   * rounds with `deletedAt` set (PHASE2.md §11.10); backups keep them.
   */
  deletedAt?: string
  /**
   * Whose round this is: the `userId` signed in when it was made, or `'local'`
   * if nobody was, until the first account to sign in adopts it. Drives the
   * logout rule (§11.5): on logout we clear rounds whose `owner` is a userId and
   * keep `owner === 'local'`. It does NOT mean the server has the round; only
   * `version` says that (`hasUnsaved`).
   */
  owner?: 'local' | string
  /** Last server-stamped version seen — the LWW input + compare-and-clear key. */
  version?: number
  /** Last server-stamped write time (server-authoritative; not the arbiter's
   * client clock). */
  serverUpdatedAt?: string
  /**
   * Set by a backup restore until the server accepts the round. If sync then
   * finds the id was deleted, the round is kept as a copy under a new id rather
   * than vanishing. Local-only; never sent.
   */
  restored?: 1
  /**
   * A mark (see `sentMark`) of each copy pushed without an accepted reply yet.
   * Lets a pull recognise our own write (lost reply) instead of treating it as
   * another device's edit. Older rows hold bare `updatedAt` values. Local-only;
   * never sent.
   */
  sent?: string[]
  /**
   * What the server last had of a round with unsent edits, so that a pull can
   * tell which side changed each score and the note (`mergePull`). A clean round
   * needs none: its card is that. Local-only; never sent, never read from a file.
   */
  base?: ServerCard
}

/** Local user profile. Single row, id === 'profile'. */
export interface Profile {
  id: 'profile'
  name?: string
  /**
   * ISO timestamp of the last profile edit. Added in Phase 2 so the profile
   * reconciles by the same server-authoritative LWW as rounds (§11.6). Older
   * local profiles may lack it; treated as "never edited".
   */
  updatedAt?: string
}

/**
 * Singleton sync-cursor/state row (id === 'sync'). Tracks how far the client
 * has pulled and which account it is syncing. Absent until the first sync.
 */
export interface SyncState {
  id: 'sync'
  /** Server `serverTs` (epoch ms) high-water mark applied locally; the
   * `pull?since=` cursor. */
  lastPulledTs: number
  /** The account currently syncing, or null when signed out / local-only. */
  userId: string | null
  /**
   * Server time (epoch ms) at which the last completed pull began: how fresh
   * this device is. The cursor cannot say that, since it is only as recent as
   * the newest round. Drives the full-resync rule (PHASE2.md §11.3).
   */
  syncedAt?: number
}

/**
 * A published share link for a completed round, keyed by `roundId` so
 * re-sharing the same round reuses its existing link instead of minting a
 * second one and orphaning the first.
 *
 * Deliberately its OWN table rather than fields on `Round`: adding a column to
 * `Round` would drag the sync reconciliation rules and both `sync.test.ts`
 * files into what is a purely local, cosmetic concern. Shares never sync.
 */
export interface ShareRecord {
  /** The round this link was created for. */
  id: string
  /** Opaque public id — the `/r/{shareId}` path segment. */
  shareId: string
  /** Public landing-page URL, safe to hand to the OS share sheet. */
  url: string
  /** Rendered card image, used for the in-app preview. */
  imageUrl: string
  /**
   * Capability token for revoking the share. Returned by the server exactly
   * once at creation and stored only as a hash there, so if this is lost the
   * link can never be taken down.
   */
  revokeToken: string
  createdAt: string
  /**
   * What the card was drawn from. A card never changes once published, so a
   * mismatch means the link is stale. Absent on links made before this field.
   */
  snapshot?: string
  /** Replaced links, kept because their revoke tokens exist nowhere else. */
  previous?: { shareId: string; revokeToken: string }[]
}

/**
 * Small device-local facts: about the watch link, and who is signed in
 * (`accountRepo.ts`, whose rows hold tokens). Never synced or backed up.
 */
export interface LinkState {
  /** `'device'` (this install's op id), `'inbox:…'` (a message from a newer
   * watch app, kept until an update can read it), `'gone:<roundId>'` (deleted),
   * `'cleared:<roundId>'` (its owner, `value`, signed out) or `'revoke:<shareId>'` (a share
   * link still to be taken down; `value` is its revoke token). */
  id: string
  value: string
  at: number
  /** Who was signed in when an `inbox:` message arrived. */
  owner?: string
}
