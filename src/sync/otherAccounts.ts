/**
 * What to do with rounds belonging to an account other than the one now signed
 * in. Ordinarily there are none, because signing out clears them (PHASE2.md
 * §11.5). But when a saved sign-in dies, "Sign in again" leads straight to a new
 * one, which may be for somebody else, or for the same person's new account.
 */
import {
  forgetWaitingEmail,
  lastAccount,
  saveLastAccount,
  saveWaitingEmail,
  waitingEmail,
} from '@/db/accountRepo'
import { courseHolders, holdCourses } from '@/db/courseHistory'
import { db } from '@/db/db'
import { notifyScoresChanged, setScoresAside } from '@/db/scoreRepo'
import { isAccountOwned } from '@/db/visibleRounds'
import { hasUnsaved } from '@/domain/sync'
import { releaseAccountRounds, settleEarlierDeletion } from './accountDeletion'
import { deletionIntentOwner } from './deletionIntent'
import { roundTables } from './syncClient'

/** Run before the first sync as `userId`. */
export async function settleOtherAccounts(userId: string, email: string | null): Promise<void> {
  const last = await lastAccount()
  const owned = await db.rounds.filter((r) => isAccountOwned(r) && r.owner !== userId).toArray()
  const others = new Set([...owned.map((r) => r.owner as string), ...(await courseHolders())])
  others.delete(userId)
  const asked = await deletionIntentOwner()
  if (asked && asked !== userId) others.add(asked)

  for (const other of others) {
    const theirEmail = last?.userId === other ? last.email : await waitingEmail(other)
    if (await settleEarlierDeletion(other)) {
      await forgetWaitingEmail(other)
      continue
    }
    if (email && theirEmail?.toLowerCase() === email.toLowerCase()) {
      // One email, two accounts: the first was deleted and this is its successor.
      await releaseAccountRounds(other)
      await forgetWaitingEmail(other)
    } else {
      await clearSavedRounds(other, theirEmail, last?.userId === other)
    }
  }
  await forgetWaitingEmail(userId)
  await saveLastAccount({ userId, email })
}

/**
 * Somebody else signed in. Rounds the cloud has are cleared, as on sign-out.
 * Nobody agreed to lose the others, rounds in progress included, so they wait
 * here, still their owner's, never uploaded to this account and never shown to
 * anybody else (`@/db/visibleRounds`), until that person signs in. So does what the
 * courses say of them.
 */
async function clearSavedRounds(
  owner: string,
  email: string | null,
  wasLast: boolean,
): Promise<void> {
  const cleared = await db.transaction('rw', roundTables(), async () => {
    await holdCourses(owner, wasLast)
    const ids = await db.rounds.filter((r) => r.owner === owner && !hasUnsaved(r)).primaryKeys()
    await db.rounds.bulkDelete(ids)
    for (const id of ids) await setScoresAside(id, owner)
    const waiting =
      (await db.rounds.filter((r) => r.owner === owner).count()) > 0 ||
      (await courseHolders()).includes(owner)
    if (waiting && email) await saveWaitingEmail(owner, email)
    else await forgetWaitingEmail(owner)
    return ids
  })
  cleared.forEach(notifyScoresChanged)
}
