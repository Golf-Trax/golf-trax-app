/**
 * Whose rounds this device shows (PHASE2.md §11.5): those of the person it is in
 * use by, and those made with nobody signed in. Rounds waiting here for any other
 * account are never shown, opened, changed or mentioned, beyond how many there are.
 *
 * `roundsRepo`, `scoreRepo`, `coursesRepo` and `backup` all ask here, so a screen
 * that uses them needs no check of its own. ESLint keeps screens off `@/db/db`.
 */
import Dexie from 'dexie'
import { accountReady, accountSettled, usualViewer } from './accountRepo'
import { db } from './db'
import type { Round } from './types'

export function isAccountOwned(r: Round): boolean {
  return !!r.owner && r.owner !== 'local'
}

/** What a transaction that calls {@link viewerId} or {@link shown} must cover. */
export const VIEWER_TABLES = [db.rounds, db.linkState, db.syncState]

/**
 * Await before opening such a transaction. Nothing here may keep a golfer from
 * their rounds, so if moving an old sign-in fails, go by what is on disk.
 */
export async function viewerReady(): Promise<void> {
  if (Dexie.currentTransaction || accountSettled()) return
  // A Dexie promise, or a live query would lose track of what it reads next.
  await Dexie.Promise.resolve(accountReady().catch(() => undefined))
}

/**
 * The account whose rounds are shown, if any. Usually that is a row on disk. A
 * store app whose database was lost has none, but may have had its rounds restored:
 * then it is the owner of the latest, as otherwise nobody could see them.
 */
export async function viewerId(): Promise<string | null> {
  const known = await usualViewer()
  if (known !== undefined) return known
  const owned = await db.rounds.filter((r) => isAccountOwned(r) && !r.deletedAt).toArray()
  owned.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return owned[0]?.owner ?? null
}

/** The rule itself. */
export function isShownTo(viewer: string | null, r: Round): boolean {
  return !isAccountOwned(r) || r.owner === viewer
}

/** Those of `rounds` to show. Looks up who is here only if the answer matters. */
export async function shown(rounds: Round[]): Promise<Round[]> {
  if (!rounds.some(isAccountOwned)) return rounds
  await viewerReady()
  const viewer = await viewerId()
  return rounds.filter((r) => isShownTo(viewer, r))
}

/** Whether one round is to be shown. */
export async function isShown(round: Round): Promise<boolean> {
  return (await shown([round])).length > 0
}

/** Rounds waiting here for somebody else; those they have deleted only if asked for. */
export async function hiddenRounds({ deleted = false } = {}): Promise<Round[]> {
  const owned = await db.rounds
    .filter((r) => isAccountOwned(r) && (deleted || !r.deletedAt))
    .toArray()
  const visible = new Set(await shown(owned))
  return owned.filter((r) => !visible.has(r))
}
