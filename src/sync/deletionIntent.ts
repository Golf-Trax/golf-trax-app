/**
 * What the user chose when they asked to delete their account, kept until the
 * outcome is known. If the app dies, or the connection drops, between the server
 * deleting the account and this device hearing so, the next sync gets a 410 and
 * this is how their "keep my rounds" is still honoured.
 *
 * It is cleared by any answer that proves nothing was deleted, and by a successful
 * sync, so while one is saved the account may or may not exist.
 */
import { DELETION, accountReady } from '@/db/accountRepo'
import { db } from '@/db/db'

export type LocalRoundsChoice = 'keep' | 'erase'

/** Resolves once it is on disk, which must be before the server is asked. */
export async function saveDeletionIntent(userId: string, choice: LocalRoundsChoice): Promise<void> {
  await accountReady()
  await db.linkState.put({
    id: DELETION,
    value: JSON.stringify({ userId, choice }),
    at: Date.now(),
  })
}

async function read(): Promise<{ userId?: string; choice?: string } | null> {
  await accountReady()
  try {
    const row = await db.linkState.get(DELETION)
    return JSON.parse(row?.value ?? 'null') as { userId?: string; choice?: string } | null
  } catch {
    return null
  }
}

export async function readDeletionIntent(userId: string): Promise<LocalRoundsChoice | null> {
  const saved = await read()
  if (saved?.userId !== userId) return null
  return saved.choice === 'keep' || saved.choice === 'erase' ? saved.choice : null
}

/** The account a saved choice is for, if there is one. */
export async function deletionIntentOwner(): Promise<string | null> {
  return (await read())?.userId ?? null
}

/** Forget `userId`'s choice. Usable inside a transaction over `linkState`. */
export async function clearDeletionIntent(userId: string): Promise<void> {
  if ((await read())?.userId === userId) await db.linkState.delete(DELETION)
}
