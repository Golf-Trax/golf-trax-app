/**
 * Signing out clears the account's rounds from this device (PHASE2.md §11.5), so
 * first try to save what the cloud lacks, and say so if that can't be done.
 */
import { db } from '@/db/db'
import { accountReady, signedInAccount } from '@/db/accountRepo'
import { isAccountOwned } from '@/db/visibleRounds'
import {
  finishDeletionHere,
  handleAccountDeleted,
  type AccountHandle,
} from './accountDeletion'
import { allowSync, forgetAccount, isSyncStopped, stopSync } from './controller'
import { readDeletionIntent } from './deletionIntent'
import { hasUnsaved, pushableRounds, versionOf } from '@/domain/sync'
import { clearAccountRounds, sync, type GetToken } from './syncClient'
import type { SyncStatus } from './syncStore'

const SYNC_BUDGET_MS = 10_000

export interface SignOutCheck {
  /** Finished rounds, wholly or partly missing from the cloud, that would be lost. */
  unsaved: number
  /** Finished rounds it won't take, or won't take the latest edit of, which would be lost. No sync can save these. */
  refused: number
  /** Rounds still being played, which would be lost. Syncing can't save these. */
  inProgress: number
  /** Signing out will erase every round here, as chosen in a deletion whose outcome is unknown. */
  erases: boolean
}

async function atRisk(userId: string): Promise<Omit<SignOutCheck, 'erases'>> {
  await accountReady()
  const current = await signedInAccount()
  // Somebody else has signed in from another tab: this sign-out clears nothing.
  if (current && current.userId !== userId) return { unsaved: 0, refused: 0, inProgress: 0 }
  const rounds = await db.rounds.filter((r) => r.owner === userId && hasUnsaved(r)).toArray()
  // The deletion of a round the server never had loses nothing.
  const real = rounds.filter((r) => !r.deletedAt || versionOf(r) > 0)
  const inProgress = real.filter((r) => r.status === 'draft').length
  // Only a refusal leaves a finished round with something unsaved unqueued.
  const refused = real.filter((r) => r.status === 'complete' && r.dirty !== 1).length
  return { unsaved: real.length - inProgress - refused, refused, inProgress }
}

/** Whether a sync would upload anything, including rounds no account has adopted yet. */
async function canSave(userId: string): Promise<boolean> {
  const dirty = await db.rounds.where('dirty').equals(1).toArray()
  return pushableRounds(dirty).some((r) => !isAccountOwned(r) || r.owner === userId)
}

/** A sync already running when asked may have started before the latest score. */
async function saveAll(getToken: GetToken, userId: string): Promise<SyncStatus> {
  const status = await sync(getToken, userId)
  return status === 'synced' && (await canSave(userId)) ? sync(getToken, userId) : status
}

/**
 * What signing out now would cost, after one attempt to save. Null if the attempt
 * found the account deleted, which has been dealt with: there is nothing to ask.
 */
export async function checkSignOut(account: AccountHandle): Promise<SignOutCheck | null> {
  const { userId, getToken } = account
  const unsettled = () => readDeletionIntent(userId)
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false
  if (!offline && !isSyncStopped(userId) && ((await unsettled()) || (await canSave(userId)))) {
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
  const choice = await unsettled()
  if (choice) return { unsaved: 0, refused: 0, inProgress: 0, erases: choice === 'erase' }
  return { ...(await atRisk(userId)), erases: false }
}

/**
 * Sign out, whatever {@link checkSignOut} found. The rounds and the sign-in are off
 * the disk before `logout` changes anything on screen. Rejects, still signed in, if
 * that fails.
 */
export async function completeSignOut(
  account: AccountHandle,
  logout: () => void | Promise<void>,
): Promise<void> {
  const { userId } = account
  const choice = await readDeletionIntent(userId)
  if (choice) {
    await finishDeletionHere(account, choice)
    return
  }
  // Or one could start before `logout` is done, and pull the rounds back.
  stopSync(userId)
  try {
    await clearAccountRounds(userId)
  } catch (err) {
    allowSync(userId)
    throw err
  }
  await logout()
  forgetAccount(userId)
}
