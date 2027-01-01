/**
 * Settings → Account & sync (PHASE2.md §7). Renders only when sync is
 * configured for the build; otherwise the app stays a local-only MVP and this
 * section is absent entirely.
 *
 * Signed out → a one-tap "Sign in to sync across devices" (Auth0 passwordless
 * via Universal Login). Signed in → the account email, a live sync-status line,
 * and sign-out. Nothing here blocks on the network (§7).
 */
import { useState } from 'react'
import { useAuth } from '@/auth/authContext'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { useSyncStore, type SyncStatus } from '@/sync/syncStore'
import { signOutDevice } from '@/sync/controller'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '@/db/db'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { SpinnerIcon } from '@/components/icons'

const STATUS_TEXT: Record<SyncStatus, string> = {
  'signed-out': 'Sign in to sync across devices',
  syncing: 'Syncing…',
  synced: 'All changes synced',
  offline: 'Offline — will sync when you reconnect',
  paused: 'Sync paused — sign in again to resume',
  error: 'Couldn’t sync — will retry',
}

function StatusLine() {
  const status = useSyncStore((s) => s.status)
  const tone =
    status === 'error'
      ? 'text-red-600'
      : status === 'synced'
        ? 'text-fairway-700'
        : 'text-slate-500'
  return (
    <p className={`flex items-center gap-2 text-sm ${tone}`} aria-live="polite">
      {status === 'syncing' && <SpinnerIcon className="h-4 w-4" aria-hidden />}
      {STATUS_TEXT[status]}
    </p>
  )
}

/** "All changes synced" above must not hide the rounds the server refused. */
function RefusedLine() {
  const count = useLiveQuery(() =>
    db.rounds.filter((r) => r.refused === 1 && !r.deletedAt).count(),
  )
  if (!count) return null
  return (
    <p className="mt-2 text-sm font-semibold text-amber-800">
      {count === 1 ? '1 round isn’t' : `${count} rounds aren’t`} synced: the server wouldn’t accept{' '}
      {count === 1 ? 'it' : 'them'}. Look for “Not synced” under Rounds.
    </p>
  )
}

export function AccountSection() {
  const { isConfigured, isLoading, isAuthenticated, userId, email, login, logout, getToken } =
    useAuth()
  const [signInError, setSignInError] = useState<string>()
  const online = useOnlineStatus()
  const [signingOut, setSigningOut] = useState(false)
  /** Rounds whose changes would be lost by signing out, awaiting a choice. */
  const [unsynced, setUnsynced] = useState(0)
  const [failed, setFailed] = useState(false)

  // Local-only build: no account surface at all.
  if (!isConfigured) return null

  // Mirrors the post-save prompt's hand-off handling, so both sign-in entry
  // points fail the same way.
  //
  // Offline is checked up front because the catch can't see it: `login` builds
  // the authorize URL locally and navigates, so with no connection it resolves
  // and the browser leaves the app for a page it can't load. The catch stays for
  // genuine SDK failures, where floating the promise would leave an unhandled
  // rejection and make this button appear to do nothing.
  async function handleSignIn() {
    setSignInError(undefined)
    if (!online) {
      setSignInError('You’re offline. Reconnect and try again — your rounds are safe on this device.')
      return
    }
    try {
      await login()
    } catch {
      setSignInError('Couldn’t start sign-in. Please try again.')
    }
  }

  // Sign-out clears this device's account-owned rounds before redirecting, so a
  // shared device never leaks one account's synced data into the next session
  // (§11.5). Local-only rounds are kept; account rounds re-pull on next sign-in.
  // Changes that cannot be pushed first are only discarded if the golfer says so.
  async function handleSignOut(discardUnsynced = false) {
    if (!userId) return
    setUnsynced(0)
    setFailed(false)
    setSigningOut(true)
    const outcome = await signOutDevice(getToken, userId, { discardUnsynced })
    if (outcome.status === 'unsynced') setUnsynced(outcome.rounds)
    else if (outcome.status === 'failed') setFailed(true)
    else logout()
    setSigningOut(false)
  }

  return (
    <section
      aria-labelledby="account-heading"
      className="mt-6 rounded-2xl border border-slate-200 p-4"
    >
      <h2 id="account-heading" className="text-base font-semibold text-slate-900">
        Account &amp; sync
      </h2>

      {isLoading ? (
        <p className="mt-1 flex items-center gap-2 text-sm text-slate-500">
          <SpinnerIcon className="h-4 w-4" aria-hidden />
          Checking your session…
        </p>
      ) : isAuthenticated ? (
        <>
          <p className="mt-1 text-sm text-slate-500">
            Signed in{email ? ' as ' : ''}
            {email && <span className="font-medium text-slate-700">{email}</span>}. Your completed
            rounds sync across your devices.
          </p>
          <div className="mt-3">
            <StatusLine />
            <RefusedLine />
          </div>
          <button
            type="button"
            onClick={() => void handleSignOut()}
            disabled={signingOut}
            className="mt-4 flex min-h-[48px] w-full items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-3 font-semibold text-slate-700 active:bg-slate-50"
          >
            {signingOut ? 'Signing out…' : 'Sign out'}
          </button>
          {failed && (
            <p className="mt-2 text-sm text-red-600" role="alert">
              Sign-out failed, so you’re still signed in and your rounds are still on this device.
              Try again.
            </p>
          )}
          {unsynced > 0 && (
            <ConfirmDialog
              title="Changes not synced yet"
              message={`${unsynced} ${unsynced === 1 ? 'round has' : 'rounds have'} changes that exist only on this device. Signing out deletes them for good. Stay signed in to sync them later, or to export a backup first.`}
              confirmLabel="Delete and sign out"
              cancelLabel="Stay signed in"
              destructive
              onConfirm={() => void handleSignOut(true)}
              onCancel={() => setUnsynced(0)}
            />
          )}
        </>
      ) : (
        <>
          <p className="mt-1 text-sm text-slate-500">
            Sign in with just your email to sync your completed rounds across devices. You can keep
            using GolfTrax without an account — everything stays on this device.
          </p>
          <button
            type="button"
            onClick={() => void handleSignIn()}
            className="mt-4 flex min-h-[48px] w-full items-center justify-center rounded-xl bg-fairway-700 px-4 py-3 font-semibold text-white active:bg-fairway-800"
          >
            Sign in to sync
          </button>
          {signInError && (
            <p role="alert" className="mt-2 text-sm text-red-600">
              {signInError}
            </p>
          )}
        </>
      )}
    </section>
  )
}
