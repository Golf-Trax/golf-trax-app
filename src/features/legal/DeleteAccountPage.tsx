/**
 * `/delete-account`: the public page Google Play links to, for people who may no
 * longer have the app. Deletion itself is the same code as Settings.
 *
 * It renders outside the app shell on purpose. The shell starts syncing, which
 * would download the account's rounds to a browser opened only to delete them.
 */
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { useAuth } from '@/auth/authContext'
import { SpinnerIcon } from '@/components/icons'
import { countRounds } from '@/db/roundsRepo'
import { DeleteAccountDialog } from '@/features/settings/DeleteAccountDialog'
import { deleteAccount, type DeletionResult } from '@/sync/accountDeletion'
import { useSyncStore } from '@/sync/syncStore'
import { rememberDeletion } from './deletionReturn'
import { Email, LegalPage, LINK, List, P, Section } from './LegalPage'
import { publicFacts, PUBLISHER, type Publisher } from './publisher'

export function DeleteAccountPage({ publisher = PUBLISHER }: { publisher?: Publisher }) {
  const { legalName, contactEmail } = publicFacts(publisher)

  return (
    <LegalPage title="Delete your GolfTrax account">
      <P>
        You can delete your account and the rounds synced to it here, even if you no longer have the
        app.
        {legalName && ` GolfTrax is published by ${legalName}.`}
      </P>

      <DeletePanel />

      <Section title="In the app">
        <P>
          Open GolfTrax, tap the gear for Settings, then <strong>Delete account</strong> under
          “Account &amp; sync”. If you never signed in, you have no account to delete. Removing the app
          erases the rounds on your phone, but not your account or any links you shared.
        </P>
        <P>
          To delete one round and keep your account, use Rounds in the app. More in our{' '}
          <Link className={LINK} to="/privacy">
            privacy policy
          </Link>
          .
        </P>
      </Section>

      <Section title="What is deleted">
        <List>
          <li>Your sign-in, including your email address</li>
          <li>Every round synced to your account, with its scores and notes</li>
          <li>Your profile</li>
          <li>Share links you made on the device you delete from</li>
        </List>
        <P>
          Deletion starts right away and can’t be undone. If a step fails, you can try again. Our
          server also tries again when someone next syncs with GolfTrax.
        </P>
        <P>
          Share links are taken down once our server confirms the deletion. If one can’t be, GolfTrax
          tries again each time it’s opened or comes back online on that device, and Settings shows
          how many are left. If you remove the app or clear its storage first, it can’t take that
          link down.
        </P>
      </Section>

      <Section title="What is kept">
        <List>
          <li>
            We keep your account ID and the time of deletion for 31 days after the deletion is
            complete, only so that another of your devices can’t upload the old rounds again. If a
            step fails, we keep the ID until the deletion is finished.
          </li>
          <li>
            Auth0, our sign-in service, may keep sign-in logs for a limited time. So may our
            database’s automatic backups.
          </li>
          <li>
            Share links made on other devices keep working. They aren’t connected to your account
            and don’t show your name.
          </li>
          <li>
            Browsers and other apps may keep a copy of a shared card’s picture for a year or more,
            even after its link is taken down.
          </li>
        </List>
      </Section>

      <Section title="Your other devices">
        <P>
          If another device syncs within 31 days and its sign-in still works, it removes the synced
          rounds and signs out. If its sign-in has expired, the rounds stay until someone signs in or
          out on it.
        </P>
        <P>
          Rounds with changes that haven’t synced, and rounds that were never uploaded, stay on that
          device.
        </P>
      </Section>

      <Section title="If the connection drops">
        <P>
          If our server’s answer is lost, GolfTrax tells you it can’t tell whether your account was
          deleted. Try again. If it still can’t tell, you can choose{' '}
          <strong>Finish on this device</strong>, which signs you out and keeps or erases the rounds
          there, as you chose. Your account may still exist, so sign in later with the same email and
          delete it again to be sure.
        </P>
      </Section>

      {contactEmail && (
        <Section title="Can’t sign in?">
          <P>
            Email <Email address={contactEmail} /> from the address on your account and ask us to
            delete it. If you no longer have that address, tell us what it was and we’ll work out
            another way to check the account is yours.
          </P>
        </Section>
      )}
    </LegalPage>
  )
}

const PRIMARY =
  'mt-4 flex min-h-[48px] w-full items-center justify-center rounded-xl px-4 py-3 font-semibold text-white'

function DeletePanel() {
  const auth = useAuth()
  const { isConfigured, isLoading, isAuthenticated, userId, email, needsSignIn } = auth
  const roundCount = useLiveQuery(() => countRounds(), [])
  const [confirming, setConfirming] = useState(false)
  /** What the deletion reported, once it has succeeded. */
  const [outcome, setOutcome] = useState<string | null>(null)

  function signIn() {
    rememberDeletion()
    auth.login()
  }

  /** The report is written for Settings; take it, so it isn't shown twice. */
  function report(result: DeletionResult): DeletionResult {
    if (result.ok) {
      const { notice, setNotice } = useSyncStore.getState()
      setNotice(null)
      setOutcome(notice ?? 'Your account has been deleted.')
      return result
    }
    const { finishHere } = result
    return finishHere ? { ...result, finishHere: async () => report(await finishHere()) } : result
  }

  let body
  if (outcome !== null) {
    body = <p className="font-medium text-slate-900">{outcome}</p>
  } else if (!isConfigured) {
    body = <p>Sign-in isn’t available right now. Check your connection, then reload this page.</p>
  } else if (isLoading) {
    body = (
      <p className="flex items-center gap-2 text-slate-500">
        <SpinnerIcon className="h-4 w-4" aria-hidden />
        Checking whether you’re signed in…
      </p>
    )
  } else if (isAuthenticated && userId && !needsSignIn) {
    body = (
      <>
        <p>
          You’re signed in
          {email && (
            <>
              {' '}
              as <span className="break-words font-medium text-slate-900">{email}</span>
            </>
          )}
          .
        </p>
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className={`${PRIMARY} bg-red-600 active:bg-red-700`}
        >
          Delete account
        </button>
      </>
    )
  } else {
    body = (
      <>
        <p>Sign in with the email address on your account. You’ll be asked to confirm.</p>
        <button
          type="button"
          onClick={signIn}
          className={`${PRIMARY} bg-fairway-700 active:bg-fairway-800`}
        >
          Sign in to delete
        </button>
        <p className="mt-3 text-sm text-slate-500">
          If you don’t come back to this page after signing in, open it again.
        </p>
      </>
    )
  }

  return (
    <section
      aria-label="Delete your account"
      className="mt-5 rounded-2xl border border-slate-200 bg-white p-4"
    >
      <div aria-live="polite">{body}</div>
      {confirming && userId && (
        <DeleteAccountDialog
          email={email}
          roundCount={roundCount}
          onDelete={async (choice) => {
            const { getToken, endSession } = auth
            return report(await deleteAccount({ userId, getToken, endSession }, choice))
          }}
          onClose={() => setConfirming(false)}
        />
      )}
    </section>
  )
}
