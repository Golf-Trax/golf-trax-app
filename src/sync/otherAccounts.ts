/**
 * What to do with rounds belonging to an account other than the one now signed
 * in. Ordinarily there are none, because signing out clears them (PHASE2.md
 * §11.5). But when a saved sign-in dies, "Sign in again" leads straight to a new
 * one, which may be for somebody else, or for the same person's new account.
 */
import { db } from '@/db/db'
import { notifyScoresChanged, setScoresAside } from '@/db/scoreRepo'
import { releaseAccountRounds, settleEarlierDeletion } from './accountDeletion'
import { deletionIntentOwner } from './deletionIntent'
import { isAccountOwned, roundTables } from './syncClient'

const KEY = 'golftrax.sync.account'

interface LastAccount {
  userId: string
  email: string | null
}

function readLast(): LastAccount | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? 'null') as LastAccount | null
  } catch {
    return null
  }
}

function saveLast(account: LastAccount): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(account))
  } catch {
    // Without it, a replaced account is treated as somebody else's: nothing lost.
  }
}

export function forgetLastAccount(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing stored, or nothing we can do.
  }
}

/** Run before the first sync as `userId`. */
export async function settleOtherAccounts(userId: string, email: string | null): Promise<void> {
  const last = readLast()
  const owned = await db.rounds.filter((r) => isAccountOwned(r) && r.owner !== userId).toArray()
  const others = new Set(owned.map((r) => r.owner as string))
  const asked = deletionIntentOwner()
  if (asked && asked !== userId) others.add(asked)

  for (const other of others) {
    if (await settleEarlierDeletion(other)) continue
    if (email && last?.userId === other && last.email?.toLowerCase() === email.toLowerCase()) {
      // One email, two accounts: the first was deleted and this is its successor.
      await releaseAccountRounds(other)
    } else {
      await clearSavedRounds(other)
    }
  }
  saveLast({ userId, email })
}

/**
 * Somebody else signed in. Rounds the cloud has are cleared, as on sign-out.
 * Nobody agreed to lose the others, so they wait here, still their owner's and
 * never uploaded to this account, until that person signs in or somebody signs
 * out and confirms.
 */
async function clearSavedRounds(owner: string): Promise<void> {
  const cleared = await db.transaction('rw', roundTables(), async () => {
    const ids = await db.rounds.filter((r) => r.owner === owner && r.dirty !== 1).primaryKeys()
    await db.rounds.bulkDelete(ids)
    for (const id of ids) await setScoresAside(id)
    return ids
  })
  cleared.forEach(notifyScoresChanged)
}
