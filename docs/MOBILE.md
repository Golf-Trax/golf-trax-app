# GolfTrax on iPhone, Android and the watch

One code base. The SPA in `src/` is the phone app on every platform: the browser
serves it as the PWA, and Capacitor packages the same build for the App Store and
Google Play. The watch apps are native (SwiftUI, Compose for Wear OS) because
neither watch can run a web view; they share one small, exactly specified score
core instead of sharing code.

| Where | What |
| --- | --- |
| `src/domain/scoreOps.ts` | The score core (pure TypeScript). **The reference implementation.** |
| `src/domain/watchLink.ts` | The phone⇄watch messages (pure) |
| `src/watch/` | Phone-side glue: Dexie, publishing, receiving |
| `src/native/` | Thin wrappers over the Capacitor plugins; inert in a browser |
| `conformance/score-vectors.json` | Shared test vectors. TypeScript, Kotlin and Swift must all pass them |
| `android/app` | Android phone shell + `WatchBridge` and `Vault` plugins |
| `android/scorecore` | Kotlin/JVM score core + durable store + CLI (no Android dependency) |
| `android/wear` | Wear OS app |
| `ios/App` | iPhone shell + plugins, and the watchOS app target |
| `ios/ScoreCore` | Swift package: score core + durable store + CLI |

## 1. Why an operation log

Sync between phones is last-write-wins on a whole round (`domain/sync.ts`). That
is fine for two phones an hour apart and wrong for a phone and a watch recording
the same round in a valley with no signal: one device's whole card would replace
the other's. So every score entry is an **op**. Ops are never edited or removed;
merging two devices is the union of their ops, which is why order, repetition and
loss of messages cannot matter.

`Round.holes` in IndexedDB stays what the UI, stats, backup and cloud sync read.
It is a view computed from ops. Ops are device-local, never go to the cloud.

## 2. The op

```json
{ "id": "9f2c41d07ab35e18", "round": "<round uuid>", "hole": 7, "field": "score",
  "value": 5, "t": 1798777480123, "device": "w-3fa9c1d2", "over": ["77aa01c2d3e4f506"] }
```

- `id` — 16 random lowercase hex digits. Random, not a counter: a counter that
  was not flushed before the battery died would be reused.
- `hole` — absolute hole number (1–18). `0` only for `done`.
- `field` / `value` — `score` 1–30, `putts` 0–20, `fairway` 0 or 1, `done` 1.
  `null` clears `score`, `putts` or `fairway`. Integers only.
- `t` — `max(wall clock ms, highest t already held for this round + 1)`, kept within
  0–4102444800000 (the year 2100). Outside that range the op is invalid.
- `device` — `p-`/`w-` + 8 hex digits, minted once per install. `base` is reserved (§4).
- `over` — ids of every **head** for that hole+field when the op was written.

An op that breaks any rule above is dropped on receipt, as is one whose `hole` is
not in the round. The rest of its message is still used. Two ops with the same id:
the first one held stays.

A field that already shows the entered value, with no conflict, writes no op. One
tap's ops share a `t` and are stored together or not at all.

## 3. Merging

For one round and one hole+field:

- **heads** = held ops whose id is in no other held op's `over` (for that hole+field).
- **winner** = the head with the greatest `(t, device, id)`, compared in that
  order, strings by code unit.
- **conflict** = two or more heads with *different* values. Heads agreeing is not
  a conflict.

The winner is what the card shows; **the other values are never discarded**. A
conflict is shown to the player, on phone and watch, as "Watch said 5, phone said
4", and choosing one writes a new op over all the heads. `over`, not the clock,
decides what replaced what, so a watch whose clock reset after a flat battery
cannot silently lose or win anything it had already seen.

`gir` is derived and never an op. A round is complete once any `done` op is held;
there is no un-finish. Scores that arrive after finishing are still applied, and
mark the round dirty so cloud sync sends them.

Applying new ops to a stored round touches **only the hole+fields those ops name**,
so a cloud pull that changed hole 3 is not undone by a late watch op for hole 4.

## 4. Scores without ops, and scores from the cloud

Rounds from before this feature, or changed by a cloud pull, have values no op
explains. Before publishing, or before the first op on a round, the phone runs
`explainRound`: a value with no ops gets `{id:"base-<hole>-<field>", t:0,
device:"base", over:[]}`; a value that differs from the winner gets a normal op
over the heads. Base ids are deterministic so running it twice adds nothing.
(`base-…` is the only id form allowed besides 16 hex digits.)

A cloud pull replaces the whole card. An unsent local version that would be
replaced is kept as a copy (PHASE2.md §11.2), except where it can be merged: the
pulled round is newer, neither copy is deleted, and the local one has unsent edits
and ops or a base, is not an untouched restored backup, is not our own write
coming back, and is not a `~N` copy the server never had. Then `mergePull`
(`src/domain/sync.ts`) merges score by score against `Round.base`, what the server
last had (`src/domain/serverCard.ts`):

- only the cloud changed it → the cloud's is taken, including a clear;
- only this phone changed it → the local one stays;
- both changed it, differently → the cloud's joins the log as an op from
  `p-c10d0000` ("Other device") with `over: []`. §3 picks the winner and the
  player sees both.

A clean round needs no base, as its card is the base. Whatever first edits it
stores one, and it goes when the server has the edits. It is never sent.

With no base to go by (a round left unsent by an earlier version, or never
synced), two different scores are shown as a conflict, and a value only one side
has is kept. The same holds when a push was never answered and the server has
since been written more than once: it may have had this phone's values meanwhile.

The note is compared the same way. Only if both changed it (or there is no base)
does the cloud's stay on the round and this device's go on a copy.

Every pull that changes the card also records it in the log, as ops from
`p-c10d0000` replacing the ones that showed the old value. Otherwise the log would
lag the card, and a later edit would record the pulled values as this phone's own,
newer than a correction made elsewhere. It also sends the pulled scores to the
watch; a watch edit made without having seen them shows as a conflict.

The merged round takes the cloud's version, stays dirty and is pushed in the same
sync. Repeating a pull changes nothing. The author id is phone-shaped so that watch
apps need no change to accept it; they call it the phone.

## 5. Messages

Each side publishes **everything it holds** for its live rounds as one
latest-value message. There are no acks or deltas: the newest message from each
side is sufficient, so losing every earlier one is harmless.

```json
{ "v": 1, "kind": "phone", "device": "p-…", "sentAt": 0, "active": "<round id or null>",
  "rounds": [ { "seed": { … }, "ops": [ … ] } ], "gone": ["<deleted round id>"] }
{ "v": 1, "kind": "watch", "device": "w-…", "sentAt": 0,
  "rounds": [ { "seed": { … }, "ops": [ … ] } ] }
```

`seed` = `{ id, courseId, courseName, clubName, gender, teeName, roundLength, date,
holes: [{ holeNumber, par, handicap, yardage }] }` — enough to rebuild the round on
a phone that lost it. Unknown `v` → ignore the whole message and keep it.

- The phone publishes drafts touched in the last 48 h, plus finished rounds from
  the last 7 days. `gone` lists rounds deleted in the last 30 days.
- The watch publishes every round it holds. It drops a round only when (a) the
  phone lists it in `gone`, or (b) it is complete and the phone's latest message
  held every op the watch holds. It never drops on age or for space.
  The watch may keep a finished round longer, to show its card until the next one.
- The phone's silence about a finished round it had confirmed means nothing once
  `sentAt` is more than 7 days after the round's newest `done` op. Within those 7 days
  it means the phone has lost the round (restored from an old backup, say): the watch
  keeps it, no longer counts it as on the phone, and publishes it again.
- A message may change the active round if the watch did not hold that round before, or
  if its `sentAt` is not earlier than that of the message which set the current one. A
  `sentAt` more than 1 hour earlier is a corrected clock and is accepted too.
  `active: null` follows the same rule, and when accepted clears the active round: the
  watch then shows the last finished card or the waiting screen, with its unfinished
  rounds listed so the player can reopen one. A finished round is dropped only when the
  accepted active round is a different one.
- A side that receives a message listing a round without some of the ops it holds
  publishes again, once for each such gap.
- Receiving a round the phone has never heard of creates it from the seed.
  Receiving a deleted one does nothing.
- A round waiting on the phone for an account other than the one in use (PHASE2.md
  §11.5) is neither listed nor in `gone`. Scores for it that arrive from a watch are
  stored for its owner.
- Signing out clears the account's rounds but does **not** list them in `gone`: the
  watch may hold scores the phone never got. The phone marks each `cleared:<id>`, so
  the watch can't re-create it for whoever uses the phone next. Once its owner is
  back, pulling the round or hearing of it from the watch removes the mark and the
  watch's scores merge in. A round new to the phone belongs to whoever is signed in
  on the phone when it arrives; the watch doesn't know about accounts.

iOS: `updateApplicationContext` (+ `sendMessage` when reachable, `transferFile`
over 50 KB). A failed send is retried after 5, 30, 120 and 600 seconds, then at the
next message or change in the connection; a watch just switched to, or that has just
installed the app, is sent the latest message. Android: one `DataItem` per side, set urgent; over 90 KB the text
travels as an Asset under the same `message` key. The phone's native
layer writes each inbound message to disk before handing it to JavaScript, and
deletes it only after JavaScript reports it stored.

## 6. Durability

**The player feels the haptic only after the score is on disk.**

- Watch: an append-only journal, one line per tap (all its ops together) ending in
  a CRC-32, `fsync` (`F_FULLFSYNC` on Apple) before the tap is confirmed. A torn last line is
  ignored on load. Compaction writes a new file, syncs it, then renames.
- Phone: IndexedDB with strict durability. In the store apps every round and its ops
  is also written to a native file (`Vault`: temp file, sync, rename), and on
  launch anything the vault has that IndexedDB lacks is put back.

## 7. One-tap entry

Phone, per hole: a grid, rows = score, columns = putts 1/2/3, doubled into
"Fairway hit" and "Fairway missed" on par 4s and 5s. One tap records all three and
moves on. "Lower score" and "Higher score"
shift the rows, and "0 or 4+ putts" swaps the columns, so an unusual hole is two taps
and nothing but a score above par+11 needs the keypad. Rows run from birdie to par+5. An Undo sits where
the thumb is. Nothing is ever assumed: a cell says exactly what it records.
Browser default stays the numpad, with a switch; the store apps default to one-tap.

Watch: rows = score, columns = putts 1/2/3. Tap = score + putts. Flick right = and
fairway hit, flick left = and fairway missed. One touch either way.

A tap is one press or flick by the player from the first hole showing to the
round being saved. Today: 18 scores + 18 putts + 14 fairways + 17 next + 2 to
finish = 69.

## 8. Test harness contract

- **Phone**: `npm run build:harness` → `dist-harness/`, the real app with sync and
  analytics off, plus `window.__gtHarness = { publish(): Promise<string>,
  receive(message: string): Promise<void> }`, using exactly the code the native
  bridge calls. Stored truth is IndexedDB `golftrax` (`rounds`, `scoreOps`).
  Controls have accessible names: one-tap cells are
  `"<score>, <n> putt(s)[, fairway hit|, fairway missed]"`, e.g. `"5, 2 putts, fairway missed"`.
  The switch is one button, named for what it changes to: `One-tap` or `Keypad`. Undo
  is `Undo` and writes new ops. The row and column switches are `Lower score`,
  `Higher score`, `0 or 4+ putts`; cells behind them are named the same way. Holes move
  with `Prev` / `Next`; the header reads `Hole N · i of n`. Finishing is `Review &
  Finish` (last hole) then `Save round`. A disagreement reads `Hole N <field>: Watch said
  X, phone said Y` on the entry screen and the summary, with buttons `Use watch: X` and
  `Use phone: Y`. If the watch scores the untouched hole on screen, the phone moves to
  the next open hole; it never moves away from one being entered.
- **Watch** (Kotlin and Swift, identical): a CLI taking `--dir <store>`, one JSON
  command per stdin line, one JSON reply per line, printed only once durable:
  `{"cmd":"receive","message":"…"}`, `{"cmd":"enter","round":"…","hole":7,"score":5,"putts":2,"fairway":1,"now":ms}`
  (omitted = untouched, `null` = clear), `{"cmd":"finish","round":"…","now":ms}`,
  `{"cmd":"publish"}` → `{"message":"…"}`,
  `{"cmd":"card","round":"…"}` → `{"holes":[{"holeNumber","score","putts","fairway"}],"done":bool,"conflicts":[{"hole","field","values":[…]}]}`.
  `kill -9` at any moment must lose nothing already replied to.
  Replies to `receive`, `enter` and `finish`: `{"ok":true}`, or
  `{"ok":false,"error":"…"}` with nothing stored. `card` for a round the watch no
  longer holds is an error.
  `{"cmd":"state"}` → `{"device":"…","active":"<round>"|null,"lacking":["<op id>",…]|null,"onPhone":["<round>",…]}`:
  the round the phone says is being played; the ops held here that the phone's latest
  message shows it lacks, sorted (`null` until a message arrives, and again after a
  restart); and the finished rounds the phone is known to have in full. An op is lacking
  if its round is listed without it, or is finished, not listed, and under 7 days old.
  For repeatable tests only: `--device w-<8 hex>` after `--dir <store>` names a new
  store's device, and `"ids":[…]` on `enter` (three) and `finish` (one) gives the op ids
  to use, each 16 hex digits and not yet in the round. `now` is optional everywhere.
  `scripts/watch-parity.py <scorecore> <scorecore>` runs random sequences against both
  and compares everything above after each; CI runs it Swift against Kotlin. The journal
  formats differ and are not shared.
  Kotlin: `gradle -p android/scorecore installDist` → `android/scorecore/build/install/scorecore/bin/scorecore`.
  Swift: `swift run --package-path ios/ScoreCore scorecore`.

## 9. Native plugin interface (both platforms identical)

- `WatchBridge.publish({ message })` — hand the newest phone message to the OS.
- `WatchBridge.pending()` → `{ messages: [{ id, text }] }`, oldest first, from disk.
- `WatchBridge.done({ ids })` — JavaScript has stored them; delete.
- `WatchBridge.status()` → `{ supported, paired, appInstalled, reachable }` (booleans).
- event `message` `{ id, text }` — already on disk when it fires.
- `Vault.put({ id, text })`, `Vault.remove({ id })`, `Vault.all()` → `{ items: [{ id, text }] }`.
  `put` resolves after sync+rename. `text` is opaque to native code.
