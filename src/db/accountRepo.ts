/**
 * Who is signed in on this device, and everything that must still be true after
 * the app is killed: the sign-in itself, who used it last, and an account deletion
 * whose outcome is unknown.
 *
 * It lives here rather than in localStorage because browsers write localStorage to
 * disk when they get round to it: an app killed seconds after signing out came
 * back signed in. A write here has reached the disk once it resolves, and can share
 * a transaction with the rounds it concerns.
 *
 * The `account` row is the one authority for whose a new round is. It is right
 * even on an offline cold start, before any sign-in code has loaded.
 *
 * Values include tokens. Never log a row.
 */
import { db } from './db'

export interface Account {
  userId: string
  email: string | null
}

const ACCOUNT = 'account'
const SESSION = 'session'
const LAST = 'lastAccount'
const ASK_AGAIN = 'askAgain'
/** Its `at`: localStorage is believed only about sign-ins later than this. */
const MOVED = 'signInMoved'
const AUTH0 = 'auth0:'
export const DELETION = 'deletion'

/** The same facts where earlier versions kept them. */
const OLD = {
  session: 'golftrax.auth.session',
  last: 'golftrax.sync.account',
  askAgain: 'golftrax.auth.askAgain',
  deletion: 'golftrax.accountDeletion',
  auth0Prefix: '@@auth0spajs@@',
}

const put = (id: string, value: string) => db.linkState.put({ id, value, at: Date.now() })
const get = async (id: string) => (await db.linkState.get(id))?.value ?? null

function parse<T>(text: string | null | undefined): T | null {
  try {
    return JSON.parse(text ?? 'null') as T | null
  } catch {
    return null
  }
}

// --- Moving from localStorage --------------------------------------------

function oldKeys(): string[] {
  try {
    const named = [OLD.session, OLD.last, OLD.askAgain, OLD.deletion]
    return [
      ...named.filter((k) => localStorage.getItem(k) !== null),
      ...Object.keys(localStorage).filter((k) => k.startsWith(OLD.auth0Prefix)),
    ]
  } catch {
    return []
  }
}

/** The account a value in the Auth0 SDK's cache names, if it is the one that does. */
export function accountInAuth0Entry(key: string, text: string): Account | null {
  if (!key.endsWith('@@user@@')) return null
  const user = parse<{ decodedToken?: { user?: { sub?: unknown; email?: unknown } } }>(text)
    ?.decodedToken?.user
  if (typeof user?.sub !== 'string') return null
  return { userId: user.sub, email: typeof user.email === 'string' ? user.email : null }
}

/**
 * When, by this device's clock, the Auth0 SDK was last given a token. NaN if this
 * isn't a token entry. Once it expires the SDK drops `expires_in`; the expiry is
 * then the earliest time known, and errs the safe way.
 */
function tokenTime(text: string): number {
  const entry = parse<{ expiresAt?: number; body?: { expires_in?: number } }>(text)
  return (Number(entry?.expiresAt) - (entry?.body?.expires_in ?? 0)) * 1000
}

/** How long before a token's expiry the SDK may already treat it as expired, and more. */
const STRIPPED_EARLY_MS = 120_000

/** Whether a token entry was certainly issued after `time`. */
function issuedAfter(text: string, time: number): boolean {
  const stripped =
    parse<{ body?: { expires_in?: number } }>(text)?.body?.expires_in === undefined
  // Stripped, it shows only its expiry. One stripped by `time` had expired by then.
  return tokenTime(text) - (stripped ? STRIPPED_EARLY_MS : 0) > time
}

/**
 * Earlier versions left rounds made while signed in as `'local'` until they were
 * uploaded. `since` is a moment at which `userId` was signed in, and they still
 * are, so a round made later is theirs. An older one may be from before they
 * signed in, perhaps by somebody else, and nothing says which: it stays `'local'`.
 */
async function adoptSince(userId: string, since: number): Promise<void> {
  await db.rounds
    .where('dirty')
    .equals(1)
    .filter((r) => r.owner === 'local' && r.version === undefined && Date.parse(r.date) > since)
    .modify({ owner: userId })
}

/**
 * Bring over what an earlier version left in localStorage. Removing it there is as
 * slow to reach the disk as everything else, so the `signInMoved` row, not its
 * absence, is what stops it from being believed again.
 *
 * After the move, old code can still sign somebody in (a rollback, or a tab left
 * open). That is newer than what is here and replaces it. Every sign-in and
 * sign-out here moves the mark, so an older copy that reappears never does.
 */
export async function moveSignIn(): Promise<void> {
  const keys = oldKeys()
  if (keys.length === 0) return
  const old = new Map(keys.map((k) => [k, localStorage.getItem(k) ?? '']))
  await db.transaction('rw', db.linkState, db.rounds, async () => {
    const moved = await db.linkState.get(MOVED)
    if (moved) {
      const auth0 = [...old].filter(([key]) => key.startsWith(OLD.auth0Prefix))
      const newer =
        auth0.some(([key, text]) => accountInAuth0Entry(key, text)) &&
        auth0.some(([, text]) => issuedAfter(text, moved.at))
      if (!newer) return
      await db.linkState.where('id').startsWith(AUTH0).delete()
      await db.linkState.bulkDelete([SESSION, ASK_AGAIN])
    }
    await put(MOVED, '1')
    const session = old.get(OLD.session)
    const saved = parse<Account>(session)
    if (session && typeof saved?.userId === 'string') {
      await put(SESSION, session)
      await put(ACCOUNT, JSON.stringify({ userId: saved.userId, email: saved.email ?? null }))
    }
    let since = NaN
    for (const [key, text] of old) {
      if (!key.startsWith(OLD.auth0Prefix)) continue
      await put(AUTH0 + key, text)
      const account = accountInAuth0Entry(key, text)
      if (account) await put(ACCOUNT, JSON.stringify(account))
      const at = tokenTime(text)
      if (!(since >= at) && !Number.isNaN(at)) since = at
    }
    const account = await signedInAccount()
    if (account) await adoptSince(account.userId, since)
    // Undated, so after the first move there is no telling these from old copies.
    if (moved) return
    const rest = [[OLD.last, LAST], [OLD.askAgain, ASK_AGAIN], [OLD.deletion, DELETION]]
    for (const [from, to] of rest) {
      const text = old.get(from)
      if (text !== undefined) await put(to, text)
    }
  })
  for (const key of keys) localStorage.removeItem(key)
}

let moving: Promise<void> | null = null
let moved = false

/** Whether {@link accountReady} has already resolved, so there is nothing to wait for. */
export const accountSettled = () => moved

/** Await before opening a transaction that reads any of these rows. */
export function accountReady(): Promise<void> {
  // On a fresh task: it writes, which a live query that happens to ask first may not.
  moving ??= (oldKeys().length === 0
    ? Promise.resolve()
    : new Promise<void>((done, fail) => setTimeout(() => void moveSignIn().then(done, fail)))
  ).then(
    () => {
      moved = true
    },
  ).catch((err) => {
    moving = null
    throw err
  })
  return moving
}

// --- Who is signed in ----------------------------------------------------

/** Usable inside a transaction over `linkState`, after {@link accountReady}. */
export async function signedInAccount(): Promise<Account | null> {
  const account = parse<Account>(await get(ACCOUNT))
  return typeof account?.userId === 'string' ? account : null
}

/**
 * Whose rounds to show: whoever is signed in, or else was last, unless they signed
 * out. Null is nobody; undefined, no record either way. Also needs `syncState`.
 */
export async function usualViewer(): Promise<string | null | undefined> {
  const account = await signedInAccount()
  if (account) return account.userId
  if ((await get(ASK_AGAIN)) !== null) return null
  const last = parse<Account>(await get(LAST))
  return last?.userId ?? (await db.syncState.get('sync'))?.userId ?? undefined
}

/** Whether the device says `userId` is signed in. Same conditions. */
export async function isSignedIn(userId: string): Promise<boolean> {
  return (await signedInAccount())?.userId === userId
}

/** The owner to give a round made now. Same conditions as {@link signedInAccount}. */
export async function newRoundOwner(): Promise<string> {
  return (await signedInAccount())?.userId ?? 'local'
}

/**
 * Forget the sign-in, if it is `userId`'s (or whoever's, when omitted). Call it in
 * the transaction that settles that account's rounds, so that no crash can part
 * the two. The next sign-in asks for an email: Auth0 may still have a browser
 * session that would silently bring the same person back.
 */
export async function forgetSignIn(userId?: string): Promise<void> {
  const account = await signedInAccount()
  if (userId !== undefined && account && account.userId !== userId) return
  await db.linkState.bulkDelete([ACCOUNT, SESSION, LAST])
  await db.linkState.where('id').startsWith(AUTH0).delete()
  await put(ASK_AGAIN, '1')
  await put(MOVED, '1')
}

/** Never rejects: signing in must still open when storage doesn't. */
export async function mustAskForEmail(): Promise<boolean> {
  try {
    await accountReady()
    return (await get(ASK_AGAIN)) !== null
  } catch {
    return false
  }
}

/** The account whose rounds were last settled on this device (`otherAccounts.ts`). */
export async function lastAccount(): Promise<Account | null> {
  await accountReady()
  return parse<Account>(await get(LAST))
}

export async function saveLastAccount(account: Account): Promise<void> {
  await put(LAST, JSON.stringify(account))
}

/**
 * The email of an account with rounds waiting here, so that they can be given to
 * its successor should that person delete it elsewhere and sign up again.
 */
const WAITING = 'waiting:'

export async function saveWaitingEmail(userId: string, email: string): Promise<void> {
  await put(WAITING + userId, email)
}

export const waitingEmail = (userId: string) => get(WAITING + userId)

export async function forgetWaitingEmail(userId: string): Promise<void> {
  await db.linkState.delete(WAITING + userId)
}

// --- The store apps' session ---------------------------------------------

export async function loadSession(): Promise<string | null> {
  await accountReady()
  return get(SESSION)
}

export async function saveSession(account: Account, session: string): Promise<void> {
  await accountReady()
  await db.transaction('rw', db.linkState, async () => {
    await put(ACCOUNT, JSON.stringify(account))
    await put(SESSION, session)
    await put(MOVED, '1')
    await db.linkState.delete(ASK_AGAIN)
  })
}

/**
 * Replace a session with its renewal, unless that account has signed out
 * meanwhile. Returns whether it was replaced.
 */
export async function renewSession(userId: string, session: string): Promise<boolean> {
  return db.transaction('rw', db.linkState, async () => {
    if ((await signedInAccount())?.userId !== userId) return false
    await put(SESSION, session)
    return true
  })
}

// --- The website's: the Auth0 SDK's cache --------------------------------

/** An entry, and whose sign-in it was part of when read. */
export async function readAuth0Entry(
  key: string,
): Promise<{ text: string | null; userId: string | null }> {
  await accountReady()
  return db.transaction('r', db.linkState, async () => ({
    text: await get(AUTH0 + key),
    userId: (await signedInAccount())?.userId ?? null,
  }))
}

export async function auth0Keys(): Promise<string[]> {
  await accountReady()
  const ids = await db.linkState.where('id').startsWith(AUTH0).primaryKeys()
  return ids.map((id) => id.slice(AUTH0.length))
}

/**
 * Store one of the SDK's entries for `userId`. Only the account already signed in
 * may write, unless this entry signs somebody in: a renewal that finishes after
 * signing out would otherwise undo it, or put one person's tokens in another's
 * sign-in. Returns whether it was stored.
 */
export async function writeAuth0Entry(
  key: string,
  text: string,
  userId: string | null,
  signingIn: boolean,
): Promise<boolean> {
  await accountReady()
  return db.transaction('rw', db.linkState, async () => {
    const named = accountInAuth0Entry(key, text)
    const signsIn = signingIn && named !== null
    if (!signsIn) {
      const writer = named?.userId ?? userId
      if (writer === null || !(await isSignedIn(writer))) return false
    }
    await put(AUTH0 + key, text)
    if (named) await put(ACCOUNT, JSON.stringify(named))
    if (signsIn) {
      await put(MOVED, '1')
      await db.linkState.delete(ASK_AGAIN)
    }
    return true
  })
}

/** Remove an entry, unless somebody other than `userId` has signed in since. */
export async function removeAuth0Entry(key: string, userId: string | null): Promise<void> {
  await accountReady()
  await db.transaction('rw', db.linkState, async () => {
    const current = await signedInAccount()
    if (userId && current && current.userId !== userId) return
    await db.linkState.delete(AUTH0 + key)
    if (key.endsWith('@@user@@')) await db.linkState.delete(ACCOUNT)
  })
}
