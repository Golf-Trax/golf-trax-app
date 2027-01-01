/**
 * Keeps a browser tab from showing one person's name after another tab has signed
 * them out or somebody else in. The rounds on screen follow the account row by
 * themselves (`@/db/visibleRounds`); the Auth0 SDK only reads it at start-up, so
 * the page is loaded again.
 */
import { liveQuery } from 'dexie'
import { accountReady, signedInAccount } from '@/db/accountRepo'
import { isSyncStopped } from '@/sync/controller'

interface Page {
  isLoading: boolean
  userId: string | null
}

/**
 * Offline and with no service worker there is nothing to load the page from, and
 * it would become an error. Wait for a connection.
 */
function reloadPage(): void {
  const reload = () => window.location.reload()
  if (navigator.onLine || navigator.serviceWorker?.controller) reload()
  else window.addEventListener('online', reload, { once: true })
}

/**
 * Call `check` whenever what the page shows changes. Only a change seen on disk
 * causes a reload, and only once, so a mismatch that reloading can't cure is not
 * reloaded for ever.
 */
export function followAccount(page: () => Page, reload: () => void = reloadPage) {
  let onDisk: string | null | undefined
  let changed = false
  let done = false

  function check(): void {
    if (!changed || done) return
    const { isLoading, userId } = page()
    // Signing in, signing out or deleting the account: this page is the cause.
    if (isLoading || (userId && isSyncStopped(userId))) return
    if (userId === onDisk) {
      changed = false
      return
    }
    done = true
    reload()
  }

  let sub: { unsubscribe(): void } | undefined
  void accountReady()
    .catch(() => undefined)
    .then(() => {
      if (done) return
      sub = liveQuery(async () => (await signedInAccount())?.userId ?? null).subscribe({
        next(userId) {
          if (onDisk !== undefined && userId !== onDisk) changed = true
          onDisk = userId
          check()
        },
        error: (err) => console.error('Could not follow the account', err),
      })
    })

  return {
    check,
    stop(): void {
      done = true
      sub?.unsubscribe()
    },
  }
}
