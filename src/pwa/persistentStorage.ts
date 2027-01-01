/**
 * Ask the browser not to evict stored rounds. By default IndexedDB is
 * "best-effort": it can be cleared under storage pressure without asking.
 *
 * The request waits until there is at least one round, so a first-time visitor
 * is never shown a permission prompt (Firefox shows one) for an empty app. It
 * needs no network, and absence, refusal and errors are all tolerated.
 */
import { liveQuery } from 'dexie'
import { hasAnyRound } from '@/db/roundsRepo'

export type StorageProtection = 'protected' | 'unprotected' | 'unsupported'

function storageManager(): StorageManager | null {
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage
  return typeof storage?.persist === 'function' && typeof storage.persisted === 'function'
    ? storage
    : null
}

/** The current state, without prompting. */
export async function getStorageProtection(): Promise<StorageProtection> {
  const storage = storageManager()
  if (!storage) return 'unsupported'
  try {
    return (await storage.persisted()) ? 'protected' : 'unprotected'
  } catch {
    return 'unprotected'
  }
}

export async function requestStorageProtection(): Promise<StorageProtection> {
  const state = await getStorageProtection()
  if (state !== 'unprotected') return state
  try {
    return (await storageManager()!.persist()) ? 'protected' : 'unprotected'
  } catch {
    return 'unprotected'
  }
}

/** Request protection as soon as there is a round to protect (at most once per page load). */
export function protectStoredRounds(): void {
  if (!storageManager()) return
  const subscription = liveQuery(() => hasAnyRound()).subscribe({
    next: (any) => {
      if (!any) return
      // Deferred: `subscription` may not be assigned yet on a synchronous emit.
      queueMicrotask(() => subscription.unsubscribe())
      void requestStorageProtection()
    },
    error: () => {},
  })
}
