/**
 * Deleting the account, and finding out that it was deleted elsewhere.
 *
 * The order is the point: stop syncing, take down this device's share links, ask
 * the server, and only once it confirms touch the rounds on this device. Every
 * failure leaves the user signed in, with their rounds as they were, able to try
 * again.
 */
import { requestAccountDeletion } from '@/api/accountApi'
import { revokeShare } from '@/api/shareApi'
import { db } from '@/db/db'
import { notifyScoresChanged } from '@/db/scoreRepo'
import { deleteShare } from '@/db/sharesRepo'
import type { Round } from '@/db/types'
import { allowSync, stopSync } from './controller'
import {
  clearDeletionIntent,
  readDeletionIntent,
  saveDeletionIntent,
  type LocalRoundsChoice,
} from './deletionIntent'
import { isAccountOwned, removeRounds, settleSync, type GetToken } from './syncClient'
import { useSyncStore } from './syncStore'

export interface AccountHandle {
  userId: string
  getToken: GetToken
  /** Forget the sign-in on this device, without navigating away. */
  endSession: () => Promise<void>
}

export type DeletionResult = { ok: true } | { ok: false; message: string }

const SYNC_GRACE_MS = 10_000
const REVOKE_BUDGET_MS = 15_000
const REVOKE_BATCH = 5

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
  stopSync(userId)
  await settleSync(SYNC_GRACE_MS)

  const token = await getToken().catch(() => null)
  if (!token) {
    allowSync(userId)
    return {
      ok: false,
      message: isOffline()
        ? 'You’re offline. Nothing was deleted. Connect to the internet and try again.'
        : 'We couldn’t confirm your sign-in. Nothing was deleted. Check your connection, or sign in again, then retry.',
    }
  }

  saveDeletionIntent(userId, choice)
  const links = await revokeShares()
  const linksGone = links.revoked > 0 ? ' Links you shared from this device no longer work.' : ''
  const outcome = await requestAccountDeletion(token)

  switch (outcome.kind) {
    case 'unavailable':
      allowSync(userId)
      return {
        ok: false,
        message: `Account deletion isn’t available on our server yet. Your account and rounds were not deleted.${linksGone}`,
      }
    case 'unauthorized':
      allowSync(userId)
      return {
        ok: false,
        message: `The server didn’t accept your sign-in, so your account was not deleted. Sign in again, then retry.${linksGone}`,
      }
    // Sync stays stopped for these two: part or all of the account may be gone,
    // and syncing would upload rounds to it again.
    case 'incomplete':
      return {
        ok: false,
        message: `We couldn’t finish deleting your account. Some of it may already be gone. The rounds on this device are unchanged and you’re still signed in. Try again to finish.${linksGone}`,
      }
    case 'no-answer':
      return {
        ok: false,
        message: `We didn’t hear back from the server, so your account may or may not be deleted. The rounds on this device are unchanged and you’re still signed in. Try again to finish.${linksGone}`,
      }
  }

  try {
    await (choice === 'keep' ? keepRounds() : eraseRounds())
  } catch {
    return {
      ok: false,
      message:
        'Your account is deleted, but this device couldn’t update its saved rounds. Try again to finish.',
    }
  }
  await endSession()
  clearDeletionIntent()
  useSyncStore.getState().setNotice(
    [
      outcome.identityRemoved
        ? 'Your account has been deleted.'
        : 'Your synced rounds and profile have been deleted, but the server couldn’t remove your sign-in email.',
      choice === 'keep'
        ? 'The rounds on this device are still here.'
        : 'The rounds on this device have been erased.',
      links.failed > 0
        ? `${links.failed} shared ${links.failed === 1 ? 'link' : 'links'} couldn’t be taken down and may still work.`
        : '',
    ]
      .filter(Boolean)
      .join(' '),
  )
  return { ok: true }
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

/**
 * Take down every link shared from this device. The server holds no record of
 * whose they are, so only the tokens stored here can. A link's record goes as
 * soon as the server confirms the link is dead, even if the deletion then fails:
 * kept, it would be handed out again the next time that round is shared.
 */
async function revokeShares(): Promise<{ revoked: number; failed: number }> {
  const shares = await db.shares.toArray()
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), REVOKE_BUDGET_MS)
  let revoked = 0
  for (let i = 0; i < shares.length && !abort.signal.aborted; i += REVOKE_BATCH) {
    const results = await Promise.allSettled(
      shares.slice(i, i + REVOKE_BATCH).map(async (s) => {
        await revokeShare(s.shareId, s.revokeToken, abort.signal)
        await deleteShare(s.id)
      }),
    )
    revoked += results.filter((r) => r.status === 'fulfilled').length
  }
  clearTimeout(timer)
  return { revoked, failed: shares.length - revoked }
}

const roundTables = () => [db.rounds, db.syncState, db.scoreOps, db.linkState]

/** As it would be had it never synced: this device's own, known to no server. */
function asLocal(round: Round): Round {
  const next: Round = { ...round, owner: 'local', dirty: 1 }
  delete next.version
  delete next.serverUpdatedAt
  return next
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

async function keepRounds(): Promise<void> {
  const removed = await db.transaction('rw', roundTables(), async () => {
    const dead = await makeLocal(await db.rounds.toArray())
    await resetSyncState()
    return dead
  })
  removed.forEach(notifyScoresChanged)
}

async function eraseRounds(): Promise<void> {
  const removed = await db.transaction(
    'rw',
    [...roundTables(), db.shares, db.profile],
    async () => {
      const ids = await db.rounds.toCollection().primaryKeys()
      await removeRounds(ids)
      await db.shares.clear()
      await db.profile.clear()
      await resetSyncState()
      return ids
    },
  )
  removed.forEach(notifyScoresChanged)
}

/**
 * The account was deleted from another device. Its synced rounds go, exactly as
 * on sign-out (§11.5); rounds with edits it never received exist nowhere else,
 * so those stay, as this device's own. Returns how many stayed.
 */
export async function releaseAccountRounds(): Promise<number> {
  const { kept, removed } = await db.transaction('rw', roundTables(), async () => {
    const owned = await db.rounds.filter(isAccountOwned).toArray()
    const unsynced = owned.filter((r) => r.dirty === 1)
    const clean = owned.filter((r) => r.dirty !== 1).map((r) => r.id)
    const dead = await makeLocal(unsynced)
    await removeRounds(clean)
    await resetSyncState()
    return { kept: unsynced.length - dead.length, removed: [...dead, ...clean] }
  })
  removed.forEach(notifyScoresChanged)
  return kept
}

/** React to a 410 `account_deleted` from any signed-in endpoint. */
export async function handleAccountDeleted(account: AccountHandle): Promise<void> {
  const { userId, endSession } = account
  if (running) return
  // Deleted from here, but the answer never arrived (or the server had only got
  // part-way): finish the job with the choice made then.
  const choice = readDeletionIntent(userId)
  if (choice) {
    const result = await deleteAccount(account, choice)
    if (!result.ok) useSyncStore.getState().setNotice(result.message)
    return
  }
  stopSync(userId)
  await settleSync(SYNC_GRACE_MS)
  const kept = await releaseAccountRounds()
  await endSession()
  useSyncStore
    .getState()
    .setNotice(
      'Your account was deleted from another device, so you’ve been signed out.' +
        (kept > 0
          ? ` ${kept} ${kept === 1 ? 'round' : 'rounds'} with changes that hadn’t synced ${kept === 1 ? 'is' : 'are'} still on this device.`
          : ''),
    )
}
