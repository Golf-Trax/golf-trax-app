/**
 * Signing out clears the account's rounds from this device (PHASE2.md §11.5), so
 * first try to save what the cloud lacks, and say so if that can't be done.
 */
import { db } from '@/db/db'
import {
  finishDeletionHere,
  handleAccountDeleted,
  type AccountHandle,
} from './accountDeletion'
import { isSyncStopped } from './controller'
import { readDeletionIntent } from './deletionIntent'
import { forgetLastAccount } from './otherAccounts'
import { clearAccountRounds, isAccountOwned, sync, type GetToken } from './syncClient'
import type { SyncStatus } from './syncStore'

const SYNC_BUDGET_MS = 10_000

export interface SignOutCheck {
  /** Rounds with changes that signing out would lose. */
  unsaved: number
  /** Signing out will erase every round here, as chosen in a deletion whose outcome is unknown. */
  erases: boolean
}

function countUnsaved(): Promise<number> {
  return db.rounds.filter((r) => isAccountOwned(r) && r.dirty === 1).count()
}

/** A sync already running when asked may have started before the latest score. */
async function saveAll(getToken: GetToken, userId: string): Promise<SyncStatus> {
  const status = await sync(getToken, userId)
  return status === 'synced' && (await countUnsaved()) > 0 ? sync(getToken, userId) : status
}

/**
 * What signing out now would cost, after one attempt to save. Null if the attempt
 * found the account deleted, which has been dealt with: there is nothing to ask.
 */
export async function checkSignOut(account: AccountHandle): Promise<SignOutCheck | null> {
  const { userId, getToken } = account
  const unsettled = () => readDeletionIntent(userId)
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false
  if (!offline && !isSyncStopped(userId) && (unsettled() || (await countUnsaved()) > 0)) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const status = await Promise.race([
      saveAll(getToken, userId),
      new Promise<null>((done) => (timer = setTimeout(() => done(null), SYNC_BUDGET_MS))),
    ])
    clearTimeout(timer)
    if (status === 'signed-out') {
      await handleAccountDeleted(account)
      return null
    }
  }
  const choice = unsettled()
  if (choice) return { unsaved: 0, erases: choice === 'erase' }
  return { unsaved: await countUnsaved(), erases: false }
}

/** Sign out, whatever {@link checkSignOut} found. */
export async function completeSignOut(account: AccountHandle, logout: () => void): Promise<void> {
  const choice = readDeletionIntent(account.userId)
  if (choice) {
    await finishDeletionHere(account, choice)
  } else {
    await clearAccountRounds()
    logout()
  }
  forgetLastAccount()
}
