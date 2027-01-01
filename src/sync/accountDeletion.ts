/**
 * Deleting the account, and finding out that it was deleted elsewhere.
 *
 * The order is the point: stop syncing, ask the server, and only once it confirms
 * touch this device's rounds and share links. Every failure leaves the user signed
 * in, with everything as it was, able to try again. If the answer is lost, the
 * choice they made stays saved (`deletionIntent.ts`) until the outcome is known or
 * they finish here without knowing.
 */
import { requestAccountDeletion } from '@/api/accountApi'
import { accountReady, forgetSignIn } from '@/db/accountRepo'
import { holdCourses, releaseCourses } from '@/db/courseHistory'
import { db } from '@/db/db'
import { notifyScoresChanged } from '@/db/scoreRepo'
import type { Round } from '@/db/types'
import { isAccountOwned, viewerId } from '@/db/visibleRounds'
import { hasUnsaved } from '@/domain/sync'
import { tokenFor } from './accountToken'
import { allowSync, forgetAccount, stopSync } from './controller'
import {
  clearDeletionIntent,
  readDeletionIntent,
  saveDeletionIntent,
  type LocalRoundsChoice,
} from './deletionIntent'
import { countRevocations, queueRevocations, retryRevocations } from './shareRevocation'
import {
  asLocal,
  cancelSync,
  removeRounds,
  roundTables,
  settleSync,
  type GetToken,
} from './syncClient'
import { useSyncStore } from './syncStore'

export interface AccountHandle {
  userId: string
  getToken: GetToken
  /** Forget the sign-in on this device, without navigating away. */
  endSession: () => Promise<void>
}

export type DeletionResult =
  | { ok: true }
  | {
      ok: false
      message: string
      /** Set when the outcome is unknown and may stay so: settle this device without it. */
      finishHere?: () => Promise<DeletionResult>
    }

const SYNC_GRACE_MS = 10_000

let running: Promise<DeletionResult> | null = null

/** Delete the account. Concurrent calls share one attempt. Never rejects. */
export function deleteAccount(
  account: AccountHandle,
  choice: LocalRoundsChoice,
): Promise<DeletionResult> {
  running ??= run(account, choice)
    .catch(
      (): DeletionResult => ({
        ok: false,
        message: 'Something went wrong on this device. You’re still signed in. Try again.',
      }),
    )
    .finally(() => {
      running = null
    })
  return running
}

async function run(account: AccountHandle, choice: LocalRoundsChoice): Promise<DeletionResult> {
  const { userId, getToken, endSession } = account
  // A choice still saved means an earlier request may have gone through unheard.
  // Then a refusal now says nothing about that one.
  const unresolved = (await readDeletionIntent(userId)) !== null
  const unknown = (reason: string): DeletionResult => ({
    ok: false,
    message: `${reason} You asked to delete this account before and we didn’t hear back, so we can’t tell whether it still exists. You can try again, or finish on this device: that signs you out and ${choice === 'keep' ? 'keeps' : 'erases'} the rounds here.`,
    finishHere: () => finishDeletionHere(account, choice),
  })
  /** Only for answers that prove the account is untouched. */
  const untouched = async (message: string): Promise<DeletionResult> => {
    await clearDeletionIntent(userId)
    allowSync(userId)
    return { ok: false, message }
  }

  stopSync(userId)
  await settleSync(SYNC_GRACE_MS)

  const token = await tokenFor(userId, getToken).catch(() => null)
  if (unresolved || token) await saveDeletionIntent(userId, choice)
  if (!token) {
    if (unresolved) {
      return unknown(isOffline() ? 'You’re offline.' : 'We couldn’t confirm your sign-in.')
    }
    return untouched(
      isOffline()
        ? 'You’re offline. Nothing was deleted. Connect to the internet and try again.'
        : 'We couldn’t confirm your sign-in. Nothing was deleted. Check your connection, or sign in again, then retry.',
    )
  }

  const outcome = await requestAccountDeletion(token)

  switch (outcome.kind) {
    case 'unavailable':
      if (unresolved) return unknown('Our server can’t delete accounts right now.')
      return untouched(
        'Account deletion isn’t available on our server yet. Your account and rounds were not deleted.',
      )
    case 'unauthorized':
      if (unresolved) return unknown('The server didn’t accept your sign-in.')
      return untouched(
        'The server didn’t accept your sign-in, so your account was not deleted. Sign in again, then retry.',
      )
    // Sync stays stopped for these two: part or all of the account may be gone,
    // and syncing would upload rounds to it again.
    case 'incomplete':
      return {
        ok: false,
        message:
          'We couldn’t finish deleting your account. Some of it may already be gone. The rounds on this device are unchanged and you’re still signed in. Try again to finish.',
      }
    case 'no-answer':
      return {
        ok: false,
        message:
          'We didn’t hear back from the server, so your account may or may not be deleted. The rounds on this device are unchanged and you’re still signed in. Try again to finish.',
      }
  }

  try {
    await applyChoice(userId, choice, true)
  } catch {
    return {
      ok: false,
      message:
        'Your account is deleted, but this device couldn’t update its saved rounds. Try again to finish.',
    }
  }
  // From here on a crash is harmless: the disk already says signed out.
  const linksLeft = await retryRevocations().catch(() => countRevocations())
  await endSession()
  forgetAccount(userId)
  useSyncStore.getState().setNotice(
    [
      outcome.identityRemoved
        ? 'Your account has been deleted.'
        : 'Your synced rounds and profile have been deleted, but the server couldn’t remove your sign-in email.',
      WHAT_HAPPENED[choice],
      linksLeft > 0
        ? `${linksLeft} ${linksLeft === 1 ? 'link you shared still works' : 'links you shared still work'}. GolfTrax will keep trying to take ${linksLeft === 1 ? 'it' : 'them'} down whenever it’s open on this device.`
        : '',
    ]
      .filter(Boolean)
      .join(' '),
  )
  return { ok: true }
}

const WHAT_HAPPENED: Record<LocalRoundsChoice, string> = {
  keep: 'The rounds on this device are still here.',
  erase: 'Your rounds on this device have been erased.',
}

/**
 * Carry out the saved choice and sign out without knowing whether the server
 * deleted the account, for when it can no longer be asked.
 */
export async function finishDeletionHere(
  account: AccountHandle,
  choice: LocalRoundsChoice,
): Promise<DeletionResult> {
  const { userId, endSession } = account
  const { setNotice } = useSyncStore.getState()
  try {
    stopSync(userId)
    cancelSync()
    await applyChoice(userId, choice, false)
    await endSession()
  } catch {
    const message = 'Something went wrong on this device, so this isn’t finished. Try again.'
    setNotice(message)
    return { ok: false, message, finishHere: () => finishDeletionHere(account, choice) }
  }
  forgetAccount(userId)
  setNotice(
    `You’re signed out. ${WHAT_HAPPENED[choice]} We never heard whether your account was deleted, so it may still exist. To be sure, sign in with the same email and delete it again.`,
  )
  return { ok: true }
}

/**
 * Apply the choice saved for an account that has been left behind, if there is
 * one. Returns whether there was.
 */
export async function settleEarlierDeletion(userId: string): Promise<boolean> {
  const choice = await readDeletionIntent(userId)
  if (!choice) return false
  await applyChoice(userId, choice, false)
  forgetAccount(userId)
  return true
}

/** The same email now has a different account, so `userId`'s was deleted. */
export async function settleReplacedAccount(userId: string): Promise<void> {
  if (!(await settleEarlierDeletion(userId))) await releaseAccountRounds(userId)
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

/**
 * Keep or erase what is on this device, other than rounds waiting here for some
 * other account (`otherAccounts.ts`) and links to them, and forget the sign-in and
 * the choice with it, all or nothing. Links come down with an account known to be deleted.
 * Otherwise they stay with the rounds they show, unless those are erased: then
 * nothing else would be left to take them down with.
 */
async function applyChoice(
  userId: string,
  choice: LocalRoundsChoice,
  knownDeleted: boolean,
): Promise<void> {
  const removed = await db.transaction('rw', [...roundTables(), db.shares, db.profile], async () => {
    const isOthers = (r: Round) => isAccountOwned(r) && r.owner !== userId
    const others = new Set(await db.rounds.filter(isOthers).primaryKeys())
    const rounds = await db.rounds.filter((r) => !isOthers(r)).toArray()
    if (knownDeleted || choice === 'erase') await queueRevocations(others)
    const viewer = await viewerId()
    // Found unresolved once somebody else had signed in: not for them to see.
    if (choice === 'erase' && viewer && viewer !== userId) await holdCourses(userId, true)
    else await releaseCourses(userId)
    await resetSyncState()
    await forgetSignIn(userId)
    await clearDeletionIntent(userId)
    if (choice === 'keep') return makeLocal(rounds)
    const ids = rounds.map((r) => r.id)
    await removeRounds(ids)
    await db.profile.clear()
    return ids
  })
  removed.forEach(notifyScoresChanged)
}

/**
 * Turn the given rounds local. A tombstone only exists to tell the account about
 * a delete, so with the account gone it is simply removed.
 */
async function makeLocal(rounds: Round[]): Promise<string[]> {
  const dead = rounds.filter((r) => r.deletedAt).map((r) => r.id)
  await db.rounds.bulkPut(rounds.filter((r) => !r.deletedAt).map(asLocal))
  await removeRounds(dead)
  return dead
}

async function resetSyncState(): Promise<void> {
  await db.syncState.put({ id: 'sync', userId: null, lastPulledTs: 0 })
}

/**
 * The account was deleted from another device. Its synced rounds go, exactly as
 * on sign-out (§11.5); rounds or edits it never received exist nowhere else,
 * so those stay, as this device's own. Returns how many stayed.
 */
export async function releaseAccountRounds(userId: string): Promise<number> {
  await accountReady()
  const { kept, removed } = await db.transaction('rw', roundTables(), async () => {
    const owned = await db.rounds.filter((r) => r.owner === userId).toArray()
    const unsynced = owned.filter(hasUnsaved)
    const clean = owned.filter((r) => !hasUnsaved(r)).map((r) => r.id)
    const dead = await makeLocal(unsynced)
    await removeRounds(clean)
    await releaseCourses(userId)
    await resetSyncState()
    await forgetSignIn(userId)
    return { kept: unsynced.length - dead.length, removed: [...dead, ...clean] }
  })
  removed.forEach(notifyScoresChanged)
  return kept
}

let handling: Promise<void> | null = null

/** React to a 410 `account_deleted` from any signed-in endpoint. */
export function handleAccountDeleted(account: AccountHandle): Promise<void> {
  handling ??= leaveDeletedAccount(account).finally(() => {
    handling = null
  })
  return handling
}

async function leaveDeletedAccount(account: AccountHandle): Promise<void> {
  const { userId, endSession } = account
  if (running) return
  // Deleted from here, but the answer never arrived (or the server had only got
  // part-way): finish the job with the choice made then.
  const choice = await readDeletionIntent(userId)
  if (choice) {
    const result = await deleteAccount(account, choice)
    if (!result.ok) useSyncStore.getState().setNotice(result.message)
    return
  }
  stopSync(userId)
  await settleSync(SYNC_GRACE_MS)
  const kept = await releaseAccountRounds(userId)
  await endSession()
  forgetAccount(userId)
  useSyncStore
    .getState()
    .setNotice(
      'Your account was deleted from another device, so you’ve been signed out.' +
        (kept > 0
          ? ` ${kept} ${kept === 1 ? 'round' : 'rounds'} with changes that hadn’t synced ${kept === 1 ? 'is' : 'are'} still on this device.`
          : ''),
    )
}
