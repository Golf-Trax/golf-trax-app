/**
 * Share links that are to be taken down and haven't been yet.
 *
 * The server holds no record of whose links they are, so the token stored here is
 * the only thing that can ever revoke one. It is kept (in `linkState`, which
 * erasing the rounds leaves alone) until the server says the link is dead.
 */
import { revokeShare } from '@/api/shareApi'
import { db } from '@/db/db'

const PREFIX = 'revoke:'
const BUDGET_MS = 15_000
const BATCH = 5

/**
 * Mark every link shared from this device to be taken down, except those to the
 * rounds in `spare`. Needs `shares` and
 * `linkState` in the surrounding transaction. The share record goes, so that the
 * link is not handed out again the next time its round is shared.
 */
export async function queueRevocations(
  spare: ReadonlySet<string> = new Set(),
  now = Date.now(),
): Promise<void> {
  const shares = await db.shares.filter((s) => !spare.has(s.id)).toArray()
  await db.linkState.bulkPut(
    // A card that changed got a new link; the older ones are still up.
    shares
      .flatMap((s) => [s, ...(s.previous ?? [])])
      .map((s) => ({ id: PREFIX + s.shareId, value: s.revokeToken, at: now })),
  )
  await db.shares.bulkDelete(shares.map((s) => s.id))
}

const pending = () => db.linkState.where('id').startsWith(PREFIX)

export function countRevocations(): Promise<number> {
  return pending().count()
}

let running: Promise<number> | null = null

/** Try to take down every link still waiting. Returns how many remain. Never rejects. */
export function retryRevocations(): Promise<number> {
  running ??= run().finally(() => {
    running = null
  })
  return running
}

async function run(): Promise<number> {
  const rows = await pending().toArray()
  if (rows.length === 0) return 0
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), BUDGET_MS)
  let left = rows.length
  for (let i = 0; i < rows.length && !abort.signal.aborted; i += BATCH) {
    const results = await Promise.allSettled(
      rows.slice(i, i + BATCH).map(async (row) => {
        await revokeShare(row.id.slice(PREFIX.length), row.value, abort.signal)
        await db.linkState.delete(row.id)
      }),
    )
    left -= results.filter((r) => r.status === 'fulfilled').length
  }
  clearTimeout(timer)
  return left
}
