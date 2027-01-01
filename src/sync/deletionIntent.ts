/**
 * What the user chose when they asked to delete their account, kept until the
 * outcome is known. If the app dies, or the connection drops, between the server
 * deleting the account and this device hearing so, the next sync gets a 410 and
 * this is how their "keep my rounds" is still honoured.
 *
 * It is cleared by any answer that proves nothing was deleted, and by a successful
 * sync, so while one is saved the account may or may not exist.
 */
export type LocalRoundsChoice = 'keep' | 'erase'

const KEY = 'golftrax.accountDeletion'

export function saveDeletionIntent(userId: string, choice: LocalRoundsChoice): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ userId, choice }))
  } catch {
    // Best effort: without it a lost answer falls back to the 410 rule.
  }
}

function read(): { userId?: string; choice?: string } | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? 'null') as ReturnType<typeof read>
  } catch {
    return null
  }
}

export function readDeletionIntent(userId: string): LocalRoundsChoice | null {
  const saved = read()
  if (saved?.userId !== userId) return null
  return saved.choice === 'keep' || saved.choice === 'erase' ? saved.choice : null
}

/** The account a saved choice is for, if there is one. */
export function deletionIntentOwner(): string | null {
  return read()?.userId ?? null
}

export function clearDeletionIntent(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing stored, or nothing we can do.
  }
}
