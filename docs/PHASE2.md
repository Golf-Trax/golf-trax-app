# Phase 2 Design: Backend, Accounts & Sync

Status: **reviewed & hardened** · Author: design draft + hardening review ·
Supersedes the "Phase 2" bullets in `golf-app-mvp-requirements-final.md`.
Hardening decisions from the requirements review are consolidated in §11.

## 1. Goal & guiding principles

Let a user sign in and have their rounds sync across devices — **without
regressing the offline-first, no-login MVP.**

Principles that constrain every decision below:

1. **Offline-first stays intact.** The app must work fully offline, from a cold
   first launch, with no account. IndexedDB (Dexie) remains the source of truth
   the UI reads from. Sync is a background reconciliation layer, never a
   prerequisite for using the app.
2. **Accounts are optional.** Signing in *enables* cloud sync; it is never
   required to log or view rounds. Local-only remains a first-class mode.
3. **This app is standalone.** GolfTrax reuses infrastructure patterns the
   author already operates (Azure, Auth0) but shares **no** backend, database,
   or user records with any other product. Its Auth0 application, its Cosmos
   account, and its user identities are dedicated to GolfTrax.
4. **The backend is auth-issuer-agnostic.** Functions validate a JWT via the
   issuer's JWKS and read a stable user id from a claim. The rest of the design
   does not depend on *which* issuer that is, so the auth choice stays swappable.

### Non-goals for Phase 2 (deferred)

- Social/sharing, leaderboards, peer comparison (Phase 4).
- Official USGA handicap, advanced analytics (Phase 3).
- Manual course entry and geolocation "nearby courses" — these are Phase 2 in
  the original spec but are **independent of sync**; tracked as a separate slice
  (2d) after this work.
- Real-time / multi-writer collaboration. Rounds are single-user; we do not need
  CRDTs or live presence.

## 2. Decisions (locked)

| Area | Decision | Notes |
| --- | --- | --- |
| Backend | Extend GolfTrax's existing Azure Functions `/api` | Already built & deployed via the SWA workflow; no new pipeline or infra. |
| Storage | **Cosmos DB (serverless)** | Rounds are self-contained JSON documents — a natural document-store fit; serverless = pay-per-request for a personal app. |
| Auth | **Auth0**, dedicated GolfTrax tenant/application, **passwordless email magic link** | Author already operates Auth0; handles token issuance, single-use/expiry, refresh, and email delivery. |
| Account model | **Optional** — login enables sync | Preserves the frictionless MVP; local-only keeps working. |
| Sync | Per-record **last-write-wins** by a **server-stamped version**, delta (push/pull) with tombstones | Single-user records → conflicts are rare. The winner is decided by a server-authoritative version, **not** the client clock — see §11.1. |
| Conflict authority | **Server-authoritative** — server stamps `version` + `serverUpdatedAt` on every write; that decides the winner | Client wall-clock (`updatedAt`) is display/intent only; immune to device clock skew and equal-timestamp ties. |
| Delete semantics | **Delete wins** over a concurrent edit | A tombstone is never resurrected by a later edit; see §11.2. |

## 3. Why this is tractable: the MVP is already sync-ready

The current local schema (`src/db/types.ts`) needs surprisingly little to
support sync:

- **Rounds already carry a UUID `id`.** No server-assigned IDs, so no
  create-time reconciliation — a record has the same identity on every device.
- **Rounds already carry `updatedAt` (ISO).** That is exactly the field LWW
  needs to decide the winner between two versions.
- **Rounds already snapshot their hole/tee/course data.** A synced round is
  self-contained; it doesn't require the receiving device to also have the
  course cached. This keeps sync to a single logical entity.

### Gaps to close

1. **Deletes are hard deletes** (`roundsRepo.deleteRound` → `db.rounds.delete`).
   A hard delete can't propagate to other devices. → introduce **tombstones**.
2. **No per-record sync state.** We can't tell which local rounds have unsynced
   edits. → add a local `dirty` flag + a global sync cursor.
3. **Courses are cached only locally.** For sync we only strictly need to sync
   *rounds* (they're self-contained); course cache can stay device-local. See
   §6.3.

## 4. Authentication (Auth0 passwordless)

- A **dedicated Auth0 application** for GolfTrax with the **Passwordless: Email**
  connection (magic link). No passwords, no social — one field: email.
- The SPA uses Auth0's SDK to run the passwordless flow and obtain an
  **access token** (JWT) for the GolfTrax API audience.
- **Functions validate the JWT** on every `/api/sync/*` call: verify signature
  against Auth0's JWKS, check `iss`/`aud`/`exp`, and derive the user id from the
  `sub` claim. **The user id always comes from the verified token, never from
  the request body.**
- **Offline tolerance:** an expired token with no network must not break the
  app. The client treats "no valid token" as simply "sync paused" — the local
  UI keeps working; sync resumes when a token can be refreshed online.

```mermaid
sequenceDiagram
  participant U as User
  participant SPA as GolfTrax SPA
  participant A0 as Auth0 (passwordless)
  participant Fn as Azure Functions /api
  participant DB as Cosmos DB
  U->>SPA: Enter email, request link
  SPA->>A0: Start passwordless
  A0-->>U: Email magic link
  U->>A0: Click link
  A0-->>SPA: Access token (JWT)
  SPA->>Fn: POST /api/sync/push (Bearer JWT)
  Fn->>A0: Validate via JWKS
  Fn->>DB: Upsert rounds for sub=userId
  DB-->>Fn: Ack
  Fn-->>SPA: Applied + server changes
```

## 5. Data model

### 5.1 Cosmos containers

- **Container `rounds`** — one document per round.
  - Partition key: `/userId` (all of a user's rounds co-located; queries are
    always scoped to one user).
  - Document shape: the existing `Round` fields **plus** `userId`, `deletedAt`
    (nullable ISO for tombstones), a monotonic server `version` and
    `serverUpdatedAt` (both stamped by the server on every write — the LWW
    authority, see §11.1), and `serverTs` (server-stamped epoch-ms, the pull
    cursor — see the §5.1a note).
  - `userId`, `version`, `serverUpdatedAt`, and `serverTs` are **server-owned**:
    the server ignores any of these that appear in a request body and always
    (re)stamps them (§11.7).
  - **Tombstone TTL:** deleted documents carry a Cosmos per-item `ttl` so the
    server garbage-collects them 90 days after accepting them (§11.3). A device
    that last synced longer ago than the TTL must full-resync rather than trust
    deltas.
- **Container `profile`** — one document per user (`id === userId`), storing the
  profile (display name, sync metadata). Partition key `/userId`. The profile
  document also carries `version` + `serverUpdatedAt` and reconciles by the same
  server-authoritative LWW as rounds (the local `Profile` type gains an
  `updatedAt`, §11.6).
- Courses are **not** synced in this phase (see §6.3); no server container.

RU/serverless note: access is always a point-read or a single-partition query by
`userId`, which keeps RU cost minimal and predictable.

### 5.1a Pull cursor is a server-owned `serverTs`, not Cosmos `_ts`

**Decision (implementation):** the pull cursor is a **server-stamped `serverTs`
(epoch ms)** written on every accepted push, not the Cosmos-native `_ts`. `pull`
orders and keyset-paginates on `(serverTs ASC, id ASC)`.

**Why:** a stable *total* order is required so paging can't skip records that
share a timestamp (§11.9), which means a composite index on the two ordered
paths. Cosmos does **not** reliably permit composite indexes over *system*
property paths like `/_ts`, so `(/_ts, /id)` could be rejected at container
creation or fail every `pull` at query time. A user-owned field
(`/serverTs`) is always compositable, and epoch-ms resolution also makes
same-timestamp ties rarer than `_ts`'s seconds. `serverTs` is server-owned
(§11.7) and stripped from pulled rounds like `_ts`. The container's composite
index over `(/serverTs, /id)` is in `docs/PHASE2-SETUP.md`.

### 5.2 Client (Dexie) changes

Add sync bookkeeping without disturbing the existing tables:

- On `rounds`: add local-only fields:
  - `dirty: 0 | 1` — has unsynced local edits. Stored as `0/1`, not a boolean,
    because **Dexie cannot index booleans**; the push query is
    `db.rounds.where('dirty').equals(1)`, so `dirty` is added to the index.
  - `deletedAt?: string` — tombstone.
  - `owner: 'local' | string` — the `userId` signed in when the round was made,
    draft or finished, on the phone, from a backup or from a watch. `'local'`
    means nobody was signed in. This is what makes the logout rule (§11.5)
    implementable: on logout we clear rounds whose `owner` is a userId and keep
    `owner === 'local'` rounds. It does **not** say the server has the round;
    only `version` does (`hasUnsaved` in `src/domain/sync.ts`).
  - `refused?: 1` — the server rejected the last edit as malformed. It leaves the
    push queue (`dirty = 0`) but is offered again once per page load, and counts as
    unsaved at sign-out.
  - `base?` — the scores and note the server last had, kept while a round has
    unsent edits, so a pull can tell who changed what (docs/MOBILE.md §4).
  - `version?: number` / `serverUpdatedAt?: string` — the last server-stamped
    version seen, used for the compare-and-clear in §11.4 and as the LWW input.
  These fields are **not** sent to the UI as round data; they drive the sync
  engine.
- New singleton `syncState` row: `{ lastPulledTs, userId, status }`.
- Every mutation in `roundsRepo` that writes a round sets `dirty = 1` and
  refreshes `updatedAt` (most already refresh `updatedAt`).
- `deleteRound` becomes a **soft delete**: set `deletedAt` + `dirty = 1`, hide
  from queries, and only hard-remove locally *after* the tombstone has synced.
- **Every read path must exclude tombstones** (`deletedAt` set). The consumers
  to update are enumerated in §11.10 — notably `getDraftRounds`,
  `getCompletedRounds`, stats, history, round-summary, and the **backup export**
  (which currently does a raw `db.rounds.toArray()`).
- A Dexie schema **version bump** (`version(2)`) with a migration that backfills
  `dirty = 0`, `owner = 'local'`, and leaves `deletedAt`/`version` unset on
  existing rows (they're considered already-local, not yet synced). Adding the
  `owner` field now — rather than in the hardening slice — avoids a second
  migration later (§11.5).

## 6. Sync engine

### 6.1 Strategy

Per-record **last-write-wins**, reconciled with a two-phase **push then pull**
delta. Because a round is edited by one person on one device at a time, genuine
conflicts are rare. This is intentionally simple — no field-level merge, no CRDT.

The winner is decided by a **server-stamped version**, not the client clock
(§11.1): on each accepted push the server bumps `version`/`serverUpdatedAt`, and
a colliding write only wins if its base `version` matches the stored one (else
the client must pull and re-apply). Client `updatedAt` remains user-facing
("last edited") but is never the arbiter — this removes the clock-skew and
equal-timestamp failure modes of raw `updatedAt` LWW. **Delete wins** over a
concurrent edit (§11.2).

### 6.2 Endpoints

- `POST /api/sync/push`
  - Body: `{ rounds: Round[] }` — the caller's `dirty` rounds (incl. tombstones),
    **capped at 100 per request** (§11.8); the client pages through larger sets.
  - The server **validates every incoming round server-side** (a backend
    equivalent of `domain/backup.ts:validateRound`), **ignores** any
    `userId`/`version`/`serverUpdatedAt`/`serverTs`/`_ts` in the body, and stamps
    `userId` from the JWT (§11.7).
  - Upserts each into Cosmos under LWW: accepted **iff** the incoming base
    `version` matches the stored `version` (or the doc is new); on accept the
    server bumps `version` and `serverUpdatedAt`. A tombstone always beats a
    non-tombstone edit at the same-or-older version (delete-wins, §11.2).
  - Returns per-record results — `{ id, accepted, version, serverUpdatedAt }` —
    so the client can **compare-and-clear** `dirty` (§11.4): clear only if the
    local round is unchanged since it was pushed; otherwise leave it dirty for
    the next round-trip. Rejected records (stale base version) tell the client to
    pull and re-apply.
  - A structurally invalid round is reported `invalid` and not stored. The
    client keeps it with its account, marked `refused` and `dirty = 0`; a full
    resync leaves it, and sign-out warns before removing it (§11.5).
- `GET /api/sync/pull?since=<serverTs>&sinceId=<id>&limit=100&syncedAt=<ms>`
  - Returns the user's rounds ordered by `(serverTs, id)` with
    `(serverTs, id) > (since, sinceId)` (including tombstones), plus the new
    `maxTs`/`maxId` keyset cursor and a continuation flag. The first page of a
    run sends an empty `sinceId`, which reduces the predicate to
    `serverTs >= since` so a boundary record is re-seen, not skipped; apply is
    idempotent LWW so re-seeing is harmless (§11.9). Keyset (not OFFSET) paging
    is required so records sharing a timestamp can't be skipped across pages;
    the cursor field is a server-owned `serverTs`, not `_ts` (§5.1a).
  - Also returns `serverNow`. The client stores the one from the first page of
    a completed run as `syncedAt`. If `syncedAt` is older than the tombstone
    TTL, the server signals **full resync** instead of a delta (§11.3).
- A single round-trip = push local changes, then pull remote changes since the
  stored cursor and apply LWW locally. The client persists the new cursor **in
  the same Dexie transaction** that applies the pulled changes, so a crash can
  never advance the cursor past unapplied data (§11.4).
- **Drafts do not sync** — only `status === 'complete'` rounds are pushed/pulled
  (§11.11); drafts stay device-local until finalized.

### 6.3 Courses

Courses stay **device-local** for Phase 2. A synced round already contains the
hole/tee data the UI needs, so a second device can display and edit a round
without the course cache. The only degraded case is the "recently played"
carousel on a fresh device (empty until that device plays/looks up courses) —
acceptable, and avoids syncing a second entity now. (Revisit if we later want
cross-device recents.)

### 6.4 Anonymous → account merge

First login on a device with existing local rounds:

1. All local (`owner === 'local'`) completed rounds are marked `dirty` and
   **pushed**; the client rewrites their `owner` from `'local'` to the `userId`
   just before sending, because a lost reply leaves the server holding them, so they
   are now account-owned (and thus subject to the logout rule, §11.5).
2. Because ids are UUIDs, merging a device's history into a (possibly non-empty)
   account is collision-free — same-id rounds LWW-reconcile, new ids are added.
3. Then a normal pull brings down anything the account already had on other
   devices.

No "claim anonymous data?" prompt is needed in the simple case — local rounds
are the user's own; they simply become synced. (A future multi-account edge —
signing into account B on a device that has account A's synced data — is handled
by clearing local synced rounds on logout; see §11.5.)

### 6.5 Triggers

Sync runs: on login, on regaining connectivity (reuse the `useOnlineStatus`
hook from the MVP hardening pass), after a round is finalized, and on a light
interval while the app is foregrounded. All sync is best-effort and idempotent.

## 7. Client UX

- **Settings** (the page added in the hardening pass) gains a **Sign in** /
  account section and a **sync status** line ("All changes synced" / "Syncing…"
  / "Offline — will sync later" / "Sign in to sync across devices").
- Existing **backup export/import stays** — it's the escape hatch and the
  local-only user's story; nothing here removes it.
- No blocking spinners tied to sync; the app never waits on the network to
  render local data.

## 8. Delivery slices

1. **2a — Auth + backend skeleton.** Auth0 passwordless in the SPA; JWT
   validation in Functions (new: a JWKS validator with key caching + a shared
   `requireAuth` wrapper mirroring `api/src/shared.js`); add the `@azure/cosmos`
   dependency (the API currently ships only `@azure/functions`); provision the
   Cosmos account + `rounds`/`profile` containers (with the tombstone `ttl`
   enabled); app settings `AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `COSMOS_*`; profile
   stored server-side. **Pre-flight:** confirm Auth0 passwordless + a production
   email provider are in-plan, and run the cost check (§11.7, §9). *No round sync
   yet.* De-risks the auth path end to end. (Note: this deliberately does **not**
   use SWA EasyAuth — see the auth-issuer-agnostic principle, §1.4.)
2. **2b — Sync engine.** Client `dirty`/`owner`/tombstone/cursor bookkeeping +
   Dexie `version(2)` migration (incl. the `owner` field, added now to avoid a
   second migration); server-side round validation; `push`/`pull` endpoints;
   server-authoritative LWW; delete-wins; compare-and-clear; transactional
   cursor; anonymous→account merge; sync-status UI. This is the core of the
   phase. Reconciliation rules live in a **pure, unit-tested module** (mirroring
   `domain/backup.ts`) with the scenarios in §11.12.
3. **2c — Hardening.** Remaining edge cases, token refresh while offline
   (define the "paused" state, §9), retry/backoff, partial-sync recovery,
   stale-cursor full resync (§11.3), and executing the logout data rule whose
   *schema* landed in 2b (§11.5).
4. **2d — (separate) Manual course entry + geolocation.** Independent of sync;
   sequenced after.

## 9. Risks & open questions

- **Sync correctness is the main risk** — tombstone lifecycle, cursor drift,
  and the merge path are where bugs hide. Mitigation: put reconciliation logic
  in a **pure, unit-tested module** (mirroring the existing `src/domain/*`
  pattern) so LWW/merge/tombstone rules are tested without IndexedDB or network.
  The specific rules and their test scenarios are now pinned in §11.
- **Logout on a shared device** — **resolved** in §11.5 (clear `owner === userId`
  rounds, keep `owner === 'local'`); the schema field lands in 2b, the behavior
  in 2c.
- **Token refresh offline** — **resolved** (2c). The client treats "no valid
  token" as a distinct **`paused`** status, never an error: `runSync` acquires
  the token first (`getToken()` → `getAccessTokenSilently()`), and a `null` token
  sets `paused` and returns **without touching the network** — the local UI keeps
  working (§4). `paused` deliberately does **not** back off (that would hot-loop
  against an unrefreshable/expired token); the controller cancels any pending
  retry and sync **resumes on the next passive trigger**: reconnect, the 60s
  foreground-visible interval, or an interactive re-login. A device that is
  offline *and* holding an expired token surfaces as `offline` (the online check
  short-circuits before `getToken`) and re-derives correctly on reconnect. This
  contract is now locked by tests: the engine paths in
  `src/sync/syncClient.test.ts` (`paused` makes no network call; a token provider
  that *rejects* is treated as no-token → `paused` — the same as a `null` return,
  never an unhandled rejection and never a backoff `error` — since token
  acquisition is caught in `runSync`; a genuine push/pull failure leaves rounds
  dirty as `error`; every `/api/sync/*` call carries the `X-GolfTrax-Authorization`
  bearer) and the scheduler in `src/sync/controller.test.ts`
  (error → exponential capped backoff; `paused`/`synced`/`offline` schedule no
  retry). The logout-on-shared-device rule (§11.5) is likewise covered
  end-to-end by the shared-device lifecycle test.
- **Cost/ops** — serverless Cosmos + an Auth0 app add a (small) bill and an
  operational surface a local-only app didn't have. Cost check + Auth0
  passwordless/email-provider confirmation are now a **2a pre-flight** (§11.7).
- **Cosmos vs. relational** — locked to Cosmos; revisit only if a future feature
  needs heavy relational querying across users (none in this phase).

## 10. What does NOT change

- The local-only experience for users who never sign in.
- IndexedDB as the UI's source of truth.
- The self-contained round snapshot model.
- Backup export/import.
- The existing round-logging, stats, and history flows.

## 11. Hardening decisions

Resolved decisions from the requirements-hardening review. Each pins down a rule
the sections above reference; together they close the correctness, data-model,
and operational gaps in the original draft. Where the draft was silent, the rule
below is the one that governs.

### 11.1 Conflict authority is server-stamped, not the client clock

**Decision:** the server stamps a monotonic `version` and `serverUpdatedAt` on
every accepted write, and those decide the LWW winner. Client `updatedAt` is
kept only as a user-facing "last edited" value.

**Why:** every client timestamp comes from `new Date().toISOString()`
(`roundsRepo.ts`). Deciding a cross-device winner by that clock means a device
with a fast/wrong clock silently wins every conflict and discards correct edits.
A server-authoritative version removes clock skew *and* the equal-timestamp tie
(§11.2) in one move. (The pull cursor is server-side too — a server-stamped
`serverTs`, §5.1a — so only winner-selection needed fixing.)

**Except for unsent scores:** a newer pulled version no
longer replaces a dirty local round that has a score log. The two are merged hole
by hole and pushed again; see `docs/MOBILE.md` §4. Versions still decide whether a
push is accepted, and everything but the scores still follows LWW. This is
client-only, so `api/src/sync-core.js` has no counterpart.

### 11.2 Delete wins; equal versions are deterministic

**Decision:** a tombstone beats a concurrent non-tombstone edit at the same or
older base version — a deleted round is never resurrected by a later edit.
Genuine equal-`version` collisions are impossible because the server assigns
`version`, so there is no nondeterministic tie to break.

The winner takes the round's id, but an unpushed edit is never discarded: if it
differs from the winner (including a delete made elsewhere), it is kept as a
copy under a new id (`{id}~1`, as in §11.13). Not copied: our own write whose
reply was lost, an unpushed delete (it stays deleted), and a restored backup
older than the server's copy (its note is kept if the server's has none).

A round with a score log or a base is the exception when both copies are live and
the server's is newer: scores and note merge against what the server last had
(`mergePull`, docs/MOBILE.md §4), and no copy is made except to keep this device's
note when both changed it. A restored backup still follows the rules above.

Our own write is recognised by both its `updatedAt` and its content (`sentMark`
in `domain/sync.ts`). The time alone is not enough: restoring a backup onto
another device can add that device's note to the same round without changing
its time. Marks stored by older versions are bare times; they are still honoured
until the round is next pushed, and then dropped.

A sync can swap a round between the screen reading it and an edit landing. An
edit that would overwrite a value the screen never held keeps that version as a
copy first (`db/unsaved.ts`).

A copy moved to the next free id (`~2`, `~3`, …) because its own was taken is
still an edit, not a restored backup: it does not yield to the server.

Hand-entered course ids are only unique per device, so when comparing rounds two
hand-entered ids with the same club and course names are the same course. A pull
keeps this device's id for it.

Once a tombstone has expired the server can take the same id as new, counting
`version` from 1 again. A pulled copy with a version no higher than the local
one, but a later `serverUpdatedAt`, is therefore the current one.

### 11.3 Tombstone retention = 90 days, then full resync

**Decision:** tombstones carry a Cosmos per-item `ttl` and are GC'd 90 days after
the server accepts them (so a delete pushed late still spreads). A device that
last completed a pull more than 90 days ago must **full resync** (server signals
this on `pull`) instead of trusting a delta. It judges this on `syncedAt`, never
on the pull cursor: the cursor is only as recent as the newest round. A full
resync re-reads everything first, then drops only synced rounds the server no
longer has. Unpushed edits are never dropped.

**Why:** without a TTL, `pull` payloads grow forever (rising RU cost). With a
TTL but no resync rule, a long-offline device never learns of a delete and
re-pushes the round as alive — delete resurrection. The resync rule closes that.
Rounds the server hasn't taken (`dirty`) are kept through a resync and reconciled
with whatever the pull from 0 returns.

### 11.4 Two races: compare-and-clear + transactional cursor

- **Compare-and-clear `dirty`:** a `push` only clears `dirty` on a round whose
  local state is unchanged since it was sent (compare the pushed `version`/
  `updatedAt` against current). An edit that lands mid-flight stays `dirty` for
  the next round-trip instead of being lost.
- **Transactional cursor:** the pull cursor is written **in the same Dexie
  transaction** that applies the pulled changes. A crash between "received" and
  "applied" can therefore never advance the cursor past unapplied data.

### 11.5 Logout ownership model

**Decision:** add an `owner: 'local' | userId` field to rounds (and the migration
in 2b backfills existing rows to `'local'`). On logout, clear rounds where
`owner` is a `userId`; keep `owner === 'local'` rounds. On first push after
sign-in, account-adopted local rounds have their `owner` rewritten to the
`userId` (§6.4).

**A round belongs to whoever is signed in when it is made**, from that moment, not
from its first upload. Otherwise one that never uploaded stays `'local'` through
sign-out and is uploaded as the next person's. A round that arrives from a watch or
a backup is made when it arrives. A draft begun with nobody signed in stays
`'local'` until it is saved while someone is signed in, or pushed. Until then
sign-out keeps it, and has no need to warn about it.

**The device shows only the rounds of the person using it, and `'local'` ones.**
Somebody can sign in without the last person signing out: from a second tab, or
after a saved sign-in expires. Rounds the cloud has are then cleared. The others,
unsaved or in progress, wait here. Until their owner signs in they are never shown,
opened, changed, deleted, shared, counted, exported or overwritten by an import, and
the watch is told nothing of them. Settings says only how many there are. A course
played only in such a round is not listed as played, and a hand-entered one is not
listed at all. That holds for rounds that were cleared or deleted too: what a course
says of the earlier person is moved to its `heldFor` field, by account
(`src/db/courseHistory.ts`), and is back when they sign in, even offline. An
ordinary sign-out puts it back on the course, as it always was. The next person's sign-out or account deletion, erasing included,
leaves the waiting rounds and any links to them alone.

The rule is in `src/db/visibleRounds.ts`, and the repositories in `src/db` apply it.
ESLint keeps screens from reading the database around them. Whose rounds are shown:

| State of the device | Shown, besides `'local'` rounds |
| --- | --- |
| Signed in, online or not | That account's |
| Sign-in expired, or not read yet | The same: the `account` row is still there |
| No `account` row, but nobody signed out | The last account's |
| No record of any account (a store app's rounds restored after its database was lost) | Those of the owner of the latest round, or nobody could see any |
| After signing out or deleting the account | None. Settings still counts any that wait |

Read unfiltered on purpose: sync, settling accounts, sign-out and deletion
(`src/sync`), the vault, merging a watch's scores into a stored round, and the
watch message's check that a round is still stored.

If the owner deletes their account elsewhere and signs up again, they have a new id.
The email kept in the `waiting:` row matches them to their rounds, which become
`'local'`. Rounds of an account that nobody signs in to again wait for good.

Two consequences, accepted:

- A store app that loses its database also loses the record that somebody signed out.
  A round that was waiting then shows again, as its owner's latest. Showing a round to
  whoever holds the phone is better than hiding a golfer's own from them for good.
- Deleting an account and keeping its rounds here makes them `'local'`. Like any
  `'local'` round, they are shown to whoever uses the device, and go to the next
  account that signs in. Erasing is the choice for a shared device.

Limits:

- Two accounts can have a round with the same id, both restored from one backup. A
  pull never replaces another account's unsaved round, so the person pulling does not
  see theirs on this device while that one waits. It is safe in their account. They
  get it here the next time they sign in after the other has been saved and cleared,
  since a change of account pulls everything again. An import leaves such rounds and
  hand-entered courses out, and says how many.
- Before this rule, an import kept the `owner` written in the file. Such a round,
  marked as saved to some other account, looks exactly like one of theirs, so it is
  cleared when the next person's sign-in is settled. The backup file still has it.
- A hand-entered course nobody has a round on records no owner, so everybody sees it.

Who is signed in is the `account` row in IndexedDB (`src/db/accountRepo.ts`), read in
the transaction that stores the round, so it is right on an offline cold start.
The tokens, the last account used and an unresolved deletion live beside it. All are
on disk before the UI says signed in or out, and sign-out removes them in the same
transaction as the rounds. localStorage did neither: an app killed within seconds of
signing out came back signed in. What older versions left there is moved once; the
`signInMoved` row stops a copy that reappears after a kill from being believed.

The row is shared by every tab, and a tab can go on showing somebody who is no longer
signed in. So a sync, or an account deletion, uses a token only if it is that
account's (`src/sync/accountToken.ts`), and each of a sync's writes checks the row in
its own transaction. A page's Auth0 cache serves only the person that page shows.

Such a tab stops showing the earlier person's rounds as soon as the row changes, and
reloads itself to show who is signed in (`src/auth/followAccount.ts`). A round started
in it before then belongs to **whoever the row names**, the person now signed in, not
the one whose name is still on the page. Signing out in it clears nothing.

Old code can still sign somebody in through localStorage after the move (a tab left
open, a rollback). That is accepted only if its token is newer than the last sign-in
or sign-out here.

Rounds that older versions stored as `'local'` while signed in are adopted in that
move only if dated after the account's last token was issued. Older ones can't be
told from rounds made before sign-in and stay `'local'`.

Before clearing, sign-out tries to sync (10 s at most). If finished rounds still
lack an upload, or a round is in progress, it says so and lets the user stay signed
in. A deletion the cloud hasn't taken is reported as that: the round comes back. One
it refused is offered again each session, like a refused edit. Syncing can't save a round in progress (§11.11); finishing it can.

**Why put the field in 2b, not 2c:** the logout *behavior* is 2c, but the *field*
must exist in the `version(2)` migration or we pay for a second migration later.

A round also takes the account's `owner` as soon as it is pushed (the server may
hold it even if no reply arrives) or saved while signed in, so another account
never receives it. A round the server refuses stays with its account too, marked
`refused`: sign-out counts it as unsynced, a full resync leaves it, and it is
offered again once per page load, including when that account next signs in. Only
a round the server cannot hold (no `version`, never sent) is hard-deleted.

When sign-out had nothing to warn about, but something was saved while it was
clearing, nothing is deleted and it asks again. A push never includes another
account's rounds.

### 11.6 Profile syncs by the same LWW

`Profile` gains an `updatedAt` (it currently has only `{ id, name }`), and the
server `profile` document carries `version`/`serverUpdatedAt`, so display-name
edits reconcile by the same server-authoritative LWW as rounds.

### 11.7 Server trusts only the JWT; validates all input

- `userId` (and `version`/`serverUpdatedAt`/`serverTs`/`_ts`) always come from the server —
  any such fields in a request body are ignored and re-stamped.
- The `push` endpoint validates every incoming round **server-side** — a backend
  equivalent of `domain/backup.ts:validateRound` — before storing. The backend
  now ingests untrusted JSON and must not store anything that could corrupt the
  store or crash a future read.
- **Auth0 pre-flight (2a):** confirm passwordless is in-plan and configure a
  production email provider (Auth0's default dev email is rate-limited and not
  for production), and run the Cosmos + Auth0 MAU cost check.

### 11.8 Batching / paging

`push` accepts at most **100 rounds per request**; `pull` returns at most **100**
plus a continuation flag and the `(maxTs, maxId)` keyset cursor. First-login
merge and first pull page through rather than sending one unbounded body.

### 11.9 Pull uses a `(serverTs, id)` keyset with `>=` at the boundary

`pull` paginates by a **keyset** over the total order `(serverTs ASC, id ASC)`:
`(serverTs, id) > (since, sinceId)`. Two hazards this closes:

- **Skipping.** Ordering by a timestamp alone is not a total order (ties are
  unordered), and OFFSET paging over a non-total order can silently *skip* rows
  that share a timestamp across separate page queries. A keyset over
  `(serverTs, id)` is stable across requests and cannot skip or duplicate.
- **Boundary loss.** The first page of a run passes an empty `sinceId`, so the
  predicate reduces to `serverTs >= since` (not `>`), re-seeing any record at
  the exact cursor timestamp; apply is idempotent LWW, so re-seeing is a no-op.
  This must not be "optimized" to a strict `>` on the timestamp.

The cursor field is a **server-owned `serverTs` (epoch ms)**, not Cosmos `_ts` —
see §5.1a for why (composite-index support on system paths). Epoch-ms resolution
also makes same-timestamp ties rarer than `_ts`'s seconds.

### 11.10 Every read path excludes tombstones

Soft-deleted rounds (`deletedAt` set) must be filtered from **all** consumers:
`roundsRepo.getDraftRounds` / `getCompletedRounds` / `getRound`, the stats
aggregation, the history list, the round-summary view, and the **backup export**
(`db/backup.ts` currently does a raw `db.rounds.toArray()`). Backups **do**
include tombstones for fidelity, and import must tolerate them.

### 11.11 Drafts do not sync

Only `status === 'complete'` rounds are pushed/pulled. Drafts auto-save every
hole (`updateHolesInRound`), so syncing them would be churny and would surface
half-entered rounds on other devices. Drafts stay device-local until finalized.

### 11.12 Reconciliation test scenarios (2b acceptance)

The pure reconciliation module must cover, at minimum: offline edits on two
devices → higher server `version` wins; delete on A propagates to B; delete-vs-
edit → delete wins (§11.2); first-login merge with overlapping UUIDs →
collision-free; stale-cursor (> TTL) → full resync (§11.3); lost-ack retry →
idempotent (§11.4, §11.9); compare-and-clear preserves a mid-flight edit.

### 11.13 Restoring a backup

Rules live in `domain/restore.ts`. A restore brings back what is missing, never
replaces data with an older copy (by `updatedAt`), never puts a draft over a
saved round, and never deletes. The device keeps its `owner` and base `version`.
A later copy that would change or drop a score, putt, fairway or note the device
holds is added beside it instead (`{id}~1`), draft or saved, signed in or not.
The device's round is left as it was. A later backup from the same source updates
that copy in place.

A backup round that has to go along the chain is never dropped because a
different round holds the next id: it moves on until it finds a row that already
holds everything it does, or a free id. The same applies to a backup's `~N` copy
meeting a different one under that id, unless both have a server `version` (then
they are one document). So restoring an old backup after editing a kept copy can
add one more copy holding the old values; restoring it again adds nothing.

Restoring while signed in gives the rounds to that account; a round written for
another account loses its server facts first. Rounds and hand-entered courses that
are waiting here for somebody else (§11.5) are left alone, and no copy takes their
ids.

A restore over unpushed edits does not mark the row `restored`, so those edits do
not yield to a newer server copy. A restored round does not inherit the
`refused` mark.

Delete still wins: a deleted id is never made live again. A deleted round is
restored as a copy under a new id (`{id}~1`, then `~2`, …). If the delete is
only discovered at the next sync, the client makes that copy then, using the
local-only `restored` marker, which clears once the server accepts the round or
the golfer edits it.
A `~N` copy with no server history does not yield to a different round pulled
under its id, since another device can have made it: both are kept.
Importing rewinds the pull cursor to 0 so the next sync re-reads server state
(`syncedAt` is kept).

A restored round may already be on the server, so deleting it leaves a tombstone
even with no `version`; so does deleting a round whose push went unanswered. A
round whose identical copy is already present under another id of its chain is
not added again. A hand-entered course whose id now names a different course is
restored under a new id, and that backup's rounds follow it. Missing handicap or
yardage on a hole reads as 0.
