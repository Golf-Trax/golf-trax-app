/**
 * Settings → Account & sync (PHASE2.md §7). Renders only when sync is
 * configured for the build; otherwise the app stays a local-only MVP and this
 * section is absent entirely.
 *
 * Signed out → a one-tap "Sign in to sync across devices" (Auth0 passwordless:
 * Universal Login in a browser, an emailed code in the store apps). Signed in →
 * the account email, a live sync-status line, sign-out and account deletion. Only
 * deletion waits on the network (§7).
 */
import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { useAuth } from '@/auth/authContext'
import { useSyncStore, type SyncStatus } from '@/sync/syncStore'
import { checkSignOut, completeSignOut } from '@/sync/signOut'
import { countRevocations, retryRevocations } from '@/sync/shareRevocation'
import { deleteAccount } from '@/sync/accountDeletion'
import { countHiddenRounds, countRefusedRounds, countRounds } from '@/db/roundsRepo'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { SpinnerIcon } from '@/components/icons'
import { DeleteAccountDialog } from './DeleteAccountDialog'
import { hiddenRoundsNotice } from './hiddenRoundsNotice'
import { signOutWarning, type SignOutWarning } from './signOutWarning'

const STATUS_TEXT: Record<SyncStatus, string> = {
  'signed-out': 'Sign in to sync across devices',
  syncing: 'Syncing…',
  synced: 'All changes synced',
  offline: 'Offline — will sync when you reconnect',
  paused: 'Sync paused — sign in again to resume',
  error: 'Couldn’t sync — will retry',
  stopped: 'Sync is off — deleting your account hasn’t finished',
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
  const count = useLiveQuery(() => countRefusedRounds(), [])
  if (!count) return null
  return (
    <p className="mt-2 text-sm font-semibold text-amber-800">
      {count === 1 ? '1 round isn’t' : `${count} rounds aren’t`} synced: the server wouldn’t accept{' '}
      {count === 1 ? 'it' : 'them'}. Look for “Not synced” under Rounds.
    </p>
  )
}

export function AccountSection() {
  const {
    isConfigured,
    isLoading,
    isAuthenticated,
    userId,
    email,
    login,
    logout,
    endSession,
    needsSignIn,
    getToken,
  } = useAuth()
  const notice = useSyncStore((s) => s.notice)
  const setNotice = useSyncStore((s) => s.setNotice)
  const roundCount = useLiveQuery(() => countRounds(), [])
  const linksLeft = useLiveQuery(() => countRevocations(), []) ?? 0
  const othersRounds = hiddenRoundsNotice(useLiveQuery(() => countHiddenRounds(), []) ?? 0)
  const [deleting, setDeleting] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [warning, setWarning] = useState<SignOutWarning | null>(null)

  // Local-only build: no account surface at all.
  if (!isConfigured) return null

  const account = userId ? { userId, getToken, endSession } : null

  // Sign-out clears this device's account-owned rounds before redirecting, so a
  // shared device never leaks one account's synced data into the next session
  // (§11.5). Local-only rounds are kept; account rounds re-pull on next sign-in.
  // Any the cloud lacks would be gone for good, so those are saved or asked about.
  async function handleSignOut() {
    if (!account) return
    setSigningOut(true)
    try {
      const check = await checkSignOut(account)
      if (!check) return
      const cost = signOutWarning(check, needsSignIn)
      if (cost) setWarning(cost)
      // Something saved since the check is asked about, not lost.
      else if (!(await finishSignOut({ keepIfUnsaved: true }))) await handleSignOut()
    } finally {
      setSigningOut(false)
    }
  }

  async function finishSignOut(options?: { keepIfUnsaved: boolean }): Promise<boolean> {
    if (!account) return true
    setWarning(null)
    setSigningOut(true)
    try {
      return await completeSignOut(account, logout, options)
    } catch (err) {
      console.error('Sign-out failed', err)
      setNotice('Signing out didn’t finish. Try again.')
      return true
    } finally {
      setSigningOut(false)
    }
  }

  return (
    <section
      aria-labelledby="account-heading"
      className="mt-6 rounded-2xl border border-slate-200 p-4"
    >
      <h2 id="account-heading" className="text-base font-semibold text-slate-900">
        Account &amp; sync
      </h2>

      <div role="status">
        {notice && (
          <div className="my-3 rounded-xl bg-slate-100 px-3 pt-3 text-sm text-slate-700">
            {notice}
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="mt-1 block min-h-[44px] font-semibold text-slate-900"
            >
              OK
            </button>
          </div>
        )}
      </div>

      {linksLeft > 0 && (
        <div className="my-3 text-sm text-slate-700">
          <p>
            {linksLeft} {linksLeft === 1 ? 'link' : 'links'} you shared before deleting your account{' '}
            {linksLeft === 1 ? 'still works' : 'still work'}. GolfTrax keeps trying to take{' '}
            {linksLeft === 1 ? 'it' : 'them'} down whenever it’s open.
          </p>
          <button
            type="button"
            onClick={() => void retryRevocations()}
            className="min-h-[44px] font-semibold text-slate-900"
          >
            Try now
          </button>
        </div>
      )}

      {othersRounds && <p className="my-3 text-sm text-slate-700">{othersRounds}</p>}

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
          {needsSignIn && (
            <button
              type="button"
              onClick={login}
              className="mt-4 flex min-h-[48px] w-full items-center justify-center rounded-xl bg-fairway-700 px-4 py-3 font-semibold text-white active:bg-fairway-800"
            >
              Sign in again
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSignOut()}
            disabled={signingOut}
            className="mt-4 flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-3 font-semibold text-slate-700 active:bg-slate-50 disabled:opacity-60"
          >
            {signingOut && <SpinnerIcon className="h-4 w-4" aria-hidden />}
            {signingOut ? 'Signing out…' : 'Sign out'}
          </button>
          {warning && (
            <ConfirmDialog
              {...warning}
              cancelLabel="Stay signed in"
              destructive
              onCancel={() => setWarning(null)}
              onConfirm={() => void finishSignOut()}
            />
          )}
          <button
            type="button"
            onClick={() => setDeleting(true)}
            className="mt-2 flex min-h-[48px] w-full items-center justify-center rounded-xl px-4 py-3 font-semibold text-red-700 active:bg-red-50"
          >
            Delete account
          </button>
          {deleting && account && (
            <DeleteAccountDialog
              email={email}
              roundCount={roundCount}
              onDelete={(choice) => {
                setNotice(null)
                return deleteAccount(account, choice)
              }}
              onClose={() => setDeleting(false)}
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
            onClick={login}
            className="mt-4 flex min-h-[48px] w-full items-center justify-center rounded-xl bg-fairway-700 px-4 py-3 font-semibold text-white active:bg-fairway-800"
          >
            Sign in to sync
          </button>
        </>
      )}
    </section>
  )
}
