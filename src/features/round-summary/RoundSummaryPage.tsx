import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { getCompletedRounds, countCompletedRounds } from '@/db/roundsRepo'
import {
  getCloudPromptPrefs,
  recordCloudPromptShown,
  dismissCloudPromptForever,
  setPendingSignIn,
  clearPendingSignIn,
} from '@/db/prefsRepo'
import { saveRoundFinal } from '@/db/unsaved'
import { useActiveRound } from '@/store/activeRound'
import { triggerSync } from '@/sync/controller'
import { useAuth } from '@/auth/authContext'
import { trackEvent } from '@/analytics/gtag'
import { computeTotals, ROUND_LENGTH_LABEL } from '@/domain/round'
import { shouldPromptForCloud, isRepeatCloudPrompt, canPromptForCloud } from '@/domain/cloudPrompt'
import { CloudPromptModal } from '@/features/onboarding/CloudPromptModal'
import { isShareable, shareHighlight } from '@/domain/shareCard'
import { ChevronLeftIcon, SpinnerIcon, ShareIcon, CheckIcon } from '@/components/icons'
import { StatsWidget } from './StatsWidget'
import { Scorecard } from './Scorecard'
import { NotesField } from './NotesField'
import { HoleEditSheet } from './HoleEditSheet'

// Code-split: the share flow is only reachable from a finished round, so the
// on-course entry path never downloads it (same reasoning as StatsPage).
const ShareSheet = lazy(() =>
  import('@/features/share/ShareSheet').then((m) => ({ default: m.ShareSheet })),
)

/**
 * Round Summary & Completion (Milestone 4): full scorecard, scoped stats,
 * per-hole editing (works before and after finalize), notes, and save.
 */
export function RoundSummaryPage() {
  const navigate = useNavigate()
  const { roundId } = useParams<{ roundId: string }>()
  // Same in-memory copy as the entry screen, so hole edits show instantly and
  // the two screens can never disagree.
  const { load, patchHole, ...active } = useActiveRound()
  const round = active.roundId === roundId ? active.round : null
  const { isConfigured, isLoading, isAuthenticated, login } = useAuth()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [editIndex, setEditIndex] = useState<number | null>(null)
  // Non-null while the post-save cloud prompt is up; carries what the copy needs.
  const [cloudPrompt, setCloudPrompt] = useState<{ count: number; repeat: boolean } | null>(
    null,
  )
  // Where the current prompt's sign-in hand-off has got to. Three states because
  // two different rules key off it with different lifetimes: analytics must
  // report at most one attempt per prompt (so `failed` never returns to `none`),
  // while the dismissal guard applies only while a redirect might still land (so
  // only `in-flight` suppresses).
  const signInStateRef = useRef<'none' | 'in-flight' | 'failed'>('none')
  // Whether the permanent opt-out is in flight. Unlike "Not now", that path
  // awaits a Dexie write before it clears state, so the button stays live and
  // mounted across the await — and a double-tap would run the handler twice.
  // It also records the user's *intent* for the whole of that window: Escape or
  // the backdrop landing mid-write is still a permanent decline, because that's
  // the button they pressed.
  const dismissingRef = useRef(false)
  // Whether this prompt has already reported a dismissal. `dismissingRef` only
  // guards re-entry into the opt-out handler; Escape and the backdrop stay live
  // across its await and reach `dismissCloudPrompt` directly, so without this a
  // single prompt could emit two `cloud_prompt_dismissed` events — the exact
  // inflation the opt-out latch exists to prevent.
  const dismissedRef = useRef(false)
  // Distinguishes "just finished this round" from "reopened it from history",
  // which look identical once the round is complete.
  const [justSaved, setJustSaved] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  // Only the "Round saved" callout needs history, so first paint never reads it.
  const history = useLiveQuery(() => (justSaved ? getCompletedRounds() : undefined), [justSaved])

  useEffect(() => {
    if (roundId) void load(roundId)
  }, [roundId, load])

  const loading =
    !!roundId && (active.roundId !== roundId || active.status === 'loading')

  const shareable = round ? isShareable(round) : false

  // Warm the share chunk as soon as a round is shareable, rather than waiting
  // for the tap. Signal on a course is exactly what disappears between opening
  // a round and deciding to share it, and a chunk that can't be fetched means
  // the sheet never opens at all — so the user would get silence instead of the
  // offline message the sheet exists to show. (In production the service worker
  // precaches this; the preload is what makes it hold in dev and on a cold SW.)
  useEffect(() => {
    if (shareable) void import('@/features/share/ShareSheet')
  }, [shareable])

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center gap-2 text-slate-500">
        <SpinnerIcon className="h-6 w-6" aria-hidden />
        <span className="text-sm">Loading…</span>
      </div>
    )
  }

  if (!round) {
    return (
      <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 px-4 text-center">
        <p className="text-slate-600">That round could not be found.</p>
        <button
          type="button"
          onClick={() => navigate('/')}
          className="rounded-xl bg-fairway-700 px-4 py-2 font-semibold text-white"
        >
          Go home
        </button>
      </div>
    )
  }

  const totals = computeTotals(round.holes)
  const isComplete = round.status === 'complete'
  // Only fully-scored rounds can be shared — the card has no room to caveat a
  // half-played round. No badge is shown until history has loaded.
  const highlight = shareable && history ? shareHighlight(round, history) : null
  const vsParLabel =
    totals.vsPar === 0 ? 'E' : totals.vsPar > 0 ? `+${totals.vsPar}` : `${totals.vsPar}`
  const playedDate = new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(round.date))

  async function handleSave() {
    if (!round) return
    setSaving(true)
    setSaveError(null)
    try {
      await saveRoundFinal(round.id)
    } catch (err) {
      // Without this the button stays disabled behind a spinner forever, with
      // no indication anything went wrong.
      console.error('Failed to finalize round', err)
      setSaveError('Could not save this round. Try again.')
      setSaving(false)
      return
    }
    // Non-identifying aggregate metrics only — no opaque round/course ids reach
    // GA (mirrors the route-pattern sanitization in analytics/gtag.ts).
    // Saving a partially-scored round is supported (see the amber banner), so
    // total_score/vs_par only reflect the holes actually entered; holes_entered
    // and is_complete travel alongside so partial rounds stay separable in GA4.
    trackEvent('round_completed', {
      round_length: round.roundLength,
      hole_count: round.holes.length,
      holes_entered: totals.holesEntered,
      is_complete: totals.isComplete,
      total_score: totals.totalScore,
      vs_par: totals.vsPar,
    })
    // Best-effort: push the finalized round now if signed in (no-op otherwise).
    triggerSync()
    // Deliberately NOT navigating away. `useLiveQuery` re-renders this page in
    // its completed state, which turns the moment the round is finished — the
    // point of peak pride, and the only moment anyone would want to post about
    // — into something the user can act on, instead of ejecting them to a list.
    setSaving(false)
    setJustSaved(true)

    // Signed out on a sync-enabled build, this is the one moment the app has
    // something worth keeping to point at — offer the account here rather than
    // leaving sync discoverable only from Settings. The round is already saved
    // and the completed summary is already up, so the prompt sits on top of it.
    //
    // Everything here is strictly optional relative to the save, so a Dexie
    // failure must degrade to no prompt rather than reject out of the handler.
    //
    // The auth gate is checked first because `countCompletedRounds()` is not
    // cheap (it deserializes every completed round — see its doc), and on a
    // local-only build or for a signed-in user the answer is always no, so
    // querying first would burn that cost on every save for nothing.
    try {
      if (!canPromptForCloud({ isConfigured, isLoading, isAuthenticated })) return
      const [completedCount, prefs] = await Promise.all([
        countCompletedRounds(),
        getCloudPromptPrefs(),
      ])
      if (
        shouldPromptForCloud({ isConfigured, isLoading, isAuthenticated, completedCount, prefs })
      ) {
        // Record before rendering: a user who force-quits mid-prompt shouldn't be
        // asked again at the same milestone.
        await recordCloudPromptShown(completedCount)
        trackEvent('cloud_prompt_shown', { rounds_saved: completedCount })
        signInStateRef.current = 'none'
        dismissingRef.current = false
        dismissedRef.current = false
        setCloudPrompt({ count: completedCount, repeat: isRepeatCloudPrompt(prefs) })
      }
    } catch {
      /* prompt is optional — the round is saved either way */
    }
  }

  // `is_permanent` separates "not now" from "don't ask again" — the opt-out rate
  // is the signal for whether this prompt is wearing out its welcome, and it's
  // invisible if both decline paths report identically.
  //
  // Escape and the backdrop stay live throughout the sign-in hand-off, so the
  // modal always has an exit. The cost is that a dismissal can land after
  // `login()` was called, and by then the redirect may already be committed —
  // which would count one prompt as both a conversion and a decline. CLAUDE.md
  // says this funnel is what the cadence gets tuned on, so the decline is
  // suppressed while a hand-off is `in-flight`, rather than taking the exit away.
  //
  // Note the window is short and *not* connection-dependent: `loginWithRedirect`
  // builds the authorize URL locally and navigates, with no request in between.
  // That's precisely why being offline can't be caught here and needs its own
  // up-front guard in `CloudPromptModal`.
  // The default reads the intent latch rather than `false`, so an Escape or
  // backdrop tap that lands while the opt-out is mid-write still reports as
  // permanent — the user did press "Don't ask again"; another exit merely won
  // the race to run.
  function dismissCloudPrompt(permanent = dismissingRef.current) {
    if (dismissedRef.current) return
    dismissedRef.current = true
    if (signInStateRef.current !== 'in-flight') {
      trackEvent('cloud_prompt_dismissed', {
        rounds_saved: cloudPrompt?.count ?? 0,
        is_permanent: permanent,
      })
    }
    setCloudPrompt(null)
  }

  async function handleCloudPromptForever() {
    if (dismissingRef.current) return
    dismissingRef.current = true
    // Suppression is best-effort — if the write fails the next milestone simply
    // re-asks. What must not fail is the dismissal itself: tapping the permanent
    // opt-out and having the modal just sit there is the worst outcome for the
    // one control that exists to stop this prompt.
    try {
      await dismissCloudPromptForever()
    } catch {
      /* fall through — dismiss regardless */
    }
    dismissCloudPrompt(true)
  }

  async function handleCloudPromptSubmit(email: string) {
    // Flag the round-trip so Home can confirm the sign-in landed; a failure here
    // must not block the redirect, which is the actual point of the flow.
    try {
      await setPendingSignIn(true)
    } catch {
      /* presentation only — proceed to sign-in regardless */
    }
    // Escape and the backdrop stay live across that await, so the user may have
    // left while it ran. Honour it: report no attempt they abandoned, and — the
    // part that actually matters — don't yank them out to Auth0 after they've
    // dismissed the prompt, which would make the exit not an exit.
    //
    // Checked *after* the write rather than latching `in-flight` before it, on
    // purpose: nothing is committed yet in that window, so a dismissal there is
    // a genuine decline and `dismissCloudPrompt` should have reported it as one.
    // Latching earlier would suppress that decline and leave the prompt with no
    // terminal event at all.
    if (dismissedRef.current) {
      // Undo the write above for the same reason the rejection path below does:
      // no redirect happened, so leaving the flag set would greet a later,
      // unrelated Settings sign-in with the post-save banner.
      void clearPendingSignIn()
      return
    }
    // Once per prompt, not once per attempt: after a failed hand-off the user can
    // retry from the modal, and re-reporting would let one prompt's redirect rate
    // exceed its own impression. The event necessarily counts an attempt rather
    // than a confirmed redirect — on success the browser has navigated away
    // before we could observe it — which is how CLAUDE.md describes it.
    if (signInStateRef.current === 'none') {
      trackEvent('cloud_signin_started', { rounds_saved: cloudPrompt?.count ?? 0 })
    }
    signInStateRef.current = 'in-flight'
    try {
      // Leaves the app for Auth0's hosted login, pre-filled with this address.
      await login({ email })
    } catch (err) {
      // The redirect never started, so there is no pending conversion to protect
      // and the user is back in the modal: a decline from here is a real
      // decline, and must report as one. Only an *in-flight* hand-off suppresses
      // the dismissal.
      signInStateRef.current = 'failed'
      // Keep the persisted half of the hand-off state in step with the ref, so
      // this failure doesn't leave the flag set for a later, unrelated sign-in
      // from Settings to trip.
      //
      // This closes the *rejected* hand-off only. If the redirect succeeds and
      // the user backs out at Auth0's screen and returns signed-out, the flag
      // survives and that stale banner can still appear once. Nothing rejects
      // there and the page can't tell "came back from abandoning" from
      // "returned later", so it stays open deliberately — the banner is
      // presentational and its text is accurate whenever it does show.
      void clearPendingSignIn()
      // Rethrow — the modal needs this to clear its pending state and say so.
      throw err
    }
  }

  return (
    <main className="mx-auto min-h-screen max-w-md px-4 pb-10">
      <header className="pt-safe flex items-center justify-between gap-1 pt-3">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => navigate(isComplete ? '/rounds' : `/round/${round.id}`)}
            aria-label="Back"
            className="-ml-2 rounded-full p-2 text-slate-500 hover:bg-slate-100"
          >
            <ChevronLeftIcon className="h-6 w-6" aria-hidden />
          </button>
          <h1 className="text-xl font-bold tracking-tight">
            {isComplete ? 'Round' : 'Round summary'}
          </h1>
        </div>
      </header>

      {/* Hero */}
      <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-5 text-center shadow-sm">
        <p className="text-sm font-semibold text-slate-900">{round.courseName}</p>
        <p className="text-xs text-slate-500">
          {round.teeName} · {ROUND_LENGTH_LABEL[round.roundLength]} · {playedDate}
        </p>
        <div className="mt-4 flex items-center justify-center gap-10">
          <div>
            <p className="text-xs uppercase tracking-wide text-slate-500">Score</p>
            <p className="text-4xl font-bold tabular-nums text-slate-900">{totals.totalScore}</p>
          </div>
          <div>
            <p className="text-xs uppercase tracking-wide text-slate-500">vs Par</p>
            <p className="text-4xl font-bold tabular-nums text-fairway-700">{vsParLabel}</p>
          </div>
        </div>
        <p className="mt-3 text-xs text-slate-500">
          {totals.isComplete
            ? `${totals.holesTotal} holes · par ${totals.totalPar}`
            : `${totals.holesEntered} of ${totals.holesTotal} holes entered`}
        </p>
      </div>

      {round.refused && (
        <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          <p className="font-semibold">This round isn’t synced</p>
          <p className="mt-1">
            The server wouldn’t accept it, so it is only saved on this device. Editing it makes
            GolfTrax try again, and a backup from Settings keeps a copy.
          </p>
        </div>
      )}

      {!totals.isComplete && !isComplete && (
        <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          Some holes don’t have a score yet. You can still save — stats use only the holes you’ve
          entered — or tap a hole below to fill it in.
        </p>
      )}

      {/* Saved confirmation. Occupies the same slot as the amber partial-round
          banner above, which is the page's established "state callout" position.
          The share CTA only appears for a round worth bragging about — prompting
          on every round trains people to dismiss it, and asks them to broadcast
          rounds they aren't proud of. */}
      {justSaved && isComplete && (
        <div className="mt-4 rounded-xl border border-fairway-200 bg-fairway-50 p-4">
          <p className="flex items-center gap-2 text-sm font-semibold text-fairway-800">
            <CheckIcon className="h-5 w-5" aria-hidden />
            Round saved
          </p>
          {highlight ? (
            <>
              <p className="mt-1 text-sm text-fairway-900">{highlight.text}. Worth sharing?</p>
              <button
                type="button"
                onClick={() => setShareOpen(true)}
                className="mt-3 flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-fairway-700 px-4 py-3 font-semibold text-white active:bg-fairway-800"
              >
                <ShareIcon className="h-5 w-5" aria-hidden />
                Share this round
              </button>
            </>
          ) : (
            <p className="mt-1 text-sm text-fairway-900">
              Your stats are updated. Nice work getting it logged.
            </p>
          )}
        </div>
      )}

      <div className="mt-5 space-y-5">
        <section aria-label="Round statistics">
          <StatsWidget holes={round.holes} />
        </section>

        <section aria-label="Scorecard">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-600">Scorecard</h2>
            <span className="text-xs text-slate-500">Tap a score to edit</span>
          </div>
          <Scorecard
            holes={round.holes}
            roundLength={round.roundLength}
            onEditHole={setEditIndex}
          />
        </section>

        <section aria-label="Notes">
          <NotesField
            key={round.id}
            roundId={round.id}
            initialNotes={round.notes ?? ''}
          />
        </section>
      </div>

      {/* Actions */}
      <div className="mt-8 space-y-2">
        {isComplete ? (
          <>
            <button
              type="button"
              onClick={() => navigate('/rounds')}
              className="w-full rounded-2xl bg-fairway-700 px-4 py-4 text-lg font-semibold text-white shadow-sm active:bg-fairway-800"
            >
              Done
            </button>
            {/* Always available on a completed round, so any old round opened
                from history can be shared too — not just the one just saved. */}
            {shareable && (
              <button
                type="button"
                onClick={() => setShareOpen(true)}
                className="flex w-full items-center justify-center gap-2 rounded-2xl border border-slate-300 bg-white px-4 py-3 font-semibold text-slate-700 shadow-sm active:bg-slate-50"
              >
                <ShareIcon className="h-5 w-5" aria-hidden />
                Share
              </button>
            )}
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-fairway-700 px-4 py-4 text-lg font-semibold text-white shadow-sm active:bg-fairway-800 disabled:opacity-50"
            >
              {saving && <SpinnerIcon className="h-5 w-5" aria-hidden />}
              Save round
            </button>
            {saveError && (
              <p className="text-center text-sm text-red-600" role="alert">
                {saveError}
              </p>
            )}
            <button
              type="button"
              onClick={() => navigate(`/round/${round.id}`)}
              className="w-full rounded-2xl border border-slate-300 bg-white px-4 py-3 font-semibold text-slate-700 shadow-sm"
            >
              Back to editing
            </button>
          </>
        )}
      </div>

      {cloudPrompt && (
        <CloudPromptModal
          roundCount={cloudPrompt.count}
          showDontAskAgain={cloudPrompt.repeat}
          onSubmit={handleCloudPromptSubmit}
          onDismiss={() => dismissCloudPrompt()}
          onDismissForever={() => void handleCloudPromptForever()}
        />
      )}

      {shareOpen && (
        <Suspense fallback={null}>
          <ShareSheet round={round} onClose={() => setShareOpen(false)} />
        </Suspense>
      )}

      {editIndex !== null && round.holes[editIndex] && (
        <HoleEditSheet
          hole={round.holes[editIndex]}
          index={editIndex}
          onChange={(patch) => patchHole(editIndex, patch)}
          onClose={() => setEditIndex(null)}
        />
      )}
    </main>
  )
}
