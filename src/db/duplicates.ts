/** Removing copies of a round that have come to say the same thing (§11.14). */
import { db } from './db'
import type { ShareRecord } from './types'
import { redundantCopies } from '@/domain/restore'

/** Keep the removed round's share link reachable (and revocable) from `to`. */
async function moveShare(from: string, to: string): Promise<void> {
  const share = await db.shares.get(from)
  if (!share) return
  const target = await db.shares.get(to)
  const merged: ShareRecord = target
    ? {
        ...target,
        previous: [
          ...(target.previous ?? []),
          ...(share.previous ?? []),
          { shareId: share.shareId, revokeToken: share.revokeToken },
        ],
      }
    : { ...share, id: to }
  await db.shares.put(merged)
  await db.shares.delete(from)
}

/**
 * Soft-delete every redundant copy, marked so that it gives way to any edit.
 * The row is kept as a tombstone even if it never synced, so an edit still on
 * its way to it is not lost. `synced` is for the sync engine, just after a pull.
 * Resolves to the number removed.
 */
export async function removeDuplicateRounds({ synced = false } = {}): Promise<number> {
  return db.transaction('rw', db.rounds, db.shares, async () => {
    const found = redundantCopies(await db.rounds.toArray(), { synced })
    for (const { drop, keep } of found) {
      const held = drop.version !== undefined || !!drop.sent?.length
      await db.rounds.update(drop.id, {
        deletedAt: new Date().toISOString(),
        deduped: keep.id,
        dirty: held ? 1 : 0,
      })
      await moveShare(drop.id, keep.id)
    }
    return found.length
  })
}
