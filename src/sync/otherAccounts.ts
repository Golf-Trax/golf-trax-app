/**
 * What to do with rounds belonging to an account other than the one now signed
 * in. Ordinarily there are none, because signing out clears them (PHASE2.md
 * §11.5). But when a saved sign-in dies, "Sign in again" leads straight to a new
 * one, which may be for somebody else, or for the same person's new account.
 */
import { lastAccount, saveLastAccount } from '@/db/accountRepo'
import { db } from '@/db/db'
import { notifyScoresChanged, setScoresAside } from '@/db/scoreRepo'
import { hasUnsaved } from '@/domain/sync'
import { releaseAccountRounds, settleEarlierDeletion } from './accountDeletion'
import { deletionIntentOwner } from './deletionIntent'
import { isAccountOwned, roundTables } from './syncClient'

/** Run before the first sync as `userId`. */
export async function settleOtherAccounts(userId: string, email: string | null): Promise<void> {
  const last = await lastAccount()
  const owned = await db.rounds.filter((r) => isAccountOwned(r) && r.owner !== userId).toArray()
  const others = new Set(owned.map((r) => r.owner as string))
  const asked = await deletionIntentOwner()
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
  await saveLastAccount({ userId, email })
}

/**
 * Somebody else signed in. Rounds the cloud has are cleared, as on sign-out.
 * Nobody agreed to lose the others, rounds in progress included, so they wait
 * here, still their owner's and never uploaded to this account, until that person
 * signs in or somebody signs out and confirms.
 */
async function clearSavedRounds(owner: string): Promise<void> {
  const cleared = await db.transaction('rw', roundTables(), async () => {
    const ids = await db.rounds.filter((r) => r.owner === owner && !hasUnsaved(r)).primaryKeys()
    await db.rounds.bulkDelete(ids)
    for (const id of ids) await setScoresAside(id, owner)
    return ids
  })
  cleared.forEach(notifyScoresChanged)
}
