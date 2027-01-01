/**
 * What the user chose when they asked to delete their account, kept until the
 * outcome is known. If the app dies, or the connection drops, between the server
 * deleting the account and this device hearing so, the next sync gets a 410 and
 * this is how their "keep my rounds" is still honoured.
 *
 * A successful sync proves the account is alive and clears it, so a choice from
 * an attempt that never went through can't be applied later.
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

export function readDeletionIntent(userId: string): LocalRoundsChoice | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as {
      userId?: string
      choice?: string
    } | null
    if (saved?.userId !== userId) return null
    return saved.choice === 'keep' || saved.choice === 'erase' ? saved.choice : null
  } catch {
    return null
  }
}

export function clearDeletionIntent(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing stored, or nothing we can do.
  }
}
