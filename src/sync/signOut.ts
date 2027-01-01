/**
 * Signing out clears the account's rounds from this device (PHASE2.md §11.5), so
 * first try to save what the cloud lacks, and say so if that can't be done.
 */
import { db } from '@/db/db'
import { accountReady, signedInAccount } from '@/db/accountRepo'
import type { Round } from '@/db/types'
import { isAccountOwned } from '@/db/visibleRounds'
import {
  finishDeletionHere,
  handleAccountDeleted,
  type AccountHandle,
} from './accountDeletion'
import { allowSync, forgetAccount, isSyncStopped, stopSync } from './controller'
import { readDeletionIntent } from './deletionIntent'
import { hasUnsaved, pushableRounds } from '@/domain/sync'
import { clearAccountRounds, sync, wouldBeLost, type GetToken } from './syncClient'
import type { SyncStatus } from './syncStore'

const SYNC_BUDGET_MS = 10_000

export interface SignOutCheck {
  /** Finished rounds, wholly or partly missing from the cloud, that would be lost. */
  unsaved: number
  /** Finished rounds it won't take, or won't take the latest edit of, which would be lost. No sync can save these. */
  refused: number
  /** Rounds deleted here that are still in the cloud, and so come back: not sent yet, and not accepted. */
  unsentDeletes: number
  refusedDeletes: number
  /** Rounds still being played, which would be lost. Syncing can't save these. */
  inProgress: number
  /** Signing out will erase every round here, as chosen in a deletion whose outcome is unknown. */
  erases: boolean
}

const NOTHING = { unsaved: 0, refused: 0, inProgress: 0, unsentDeletes: 0, refusedDeletes: 0 }

async function atRisk(userId: string): Promise<Omit<SignOutCheck, 'erases'>> {
  await accountReady()
  const current = await signedInAccount()
  // Somebody else has signed in from another tab: this sign-out clears nothing.
  if (current && current.userId !== userId) return NOTHING
  const rounds = await db.rounds.filter((r) => r.owner === userId && hasUnsaved(r)).toArray()
  const live = rounds.filter((r) => !r.deletedAt)
  const finished = live.filter((r) => r.status === 'complete')
  // The deletion of a round the server never had changes nothing.
  const deletes = rounds.filter((r) => r.deletedAt && wouldBeLost(r))
  // Only a refusal leaves something unsaved unqueued.
  const queued = (list: Round[]) => list.filter((r) => r.dirty === 1).length
  return {
    unsaved: queued(finished),
    refused: finished.length - queued(finished),
    inProgress: live.length - finished.length,
    unsentDeletes: queued(deletes),
    refusedDeletes: deletes.length - queued(deletes),
  }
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
  if (choice) return { ...NOTHING, erases: choice === 'erase' }
  return { ...(await atRisk(userId)), erases: false }
}

/**
 * Sign out, whatever {@link checkSignOut} found. The rounds and the sign-in are off
 * the disk before `logout` changes anything on screen. Rejects, still signed in, if
 * that fails. With `keepIfUnsaved`, for when there was nothing to ask about, it
 * resolves false, still signed in, if something has been saved since the check.
 */
export async function completeSignOut(
  account: AccountHandle,
  logout: () => void | Promise<void>,
  { keepIfUnsaved = false } = {},
): Promise<boolean> {
  const { userId } = account
  const choice = await readDeletionIntent(userId)
  if (choice) {
    await finishDeletionHere(account, choice)
    return true
  }
  // Or one could start before `logout` is done, and pull the rounds back.
  stopSync(userId)
  try {
    if (await clearAccountRounds(userId, { keepIfUnsaved })) {
      allowSync(userId)
      return false
    }
  } catch (err) {
    allowSync(userId)
    throw err
  }
  await logout()
  forgetAccount(userId)
  return true
}
