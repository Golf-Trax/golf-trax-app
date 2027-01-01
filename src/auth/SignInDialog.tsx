/**
 * Sign-in inside the store apps: enter an email, then the code sent to it.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { useDialogFocus } from '@/components/useDialogFocus'
import { SpinnerIcon, XIcon } from '@/components/icons'
import { SignInError } from './passwordlessClient'

interface SignInDialogProps {
  initialEmail: string
  onClose: () => void
  onSend: (email: string) => Promise<void>
  onVerify: (email: string, code: string) => Promise<void>
}

const INPUT =
  'mt-1 min-h-[48px] w-full rounded-xl border border-slate-300 px-3 text-slate-900 focus:border-fairway-600 focus:outline-none focus:ring-2 focus:ring-fairway-600/30'
const PRIMARY =
  'mt-4 flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-fairway-700 px-4 font-semibold text-white active:bg-fairway-800 disabled:opacity-50'
const LINK = 'min-h-[44px] text-sm font-medium text-slate-600 active:text-slate-800 disabled:opacity-40'

export function SignInDialog({ initialEmail, onClose, onSend, onVerify }: SignInDialogProps) {
  const dialogRef = useDialogFocus<HTMLDivElement>()
  const [step, setStep] = useState<'email' | 'code'>('email')
  const [email, setEmail] = useState(initialEmail)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [resent, setResent] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, busy])

  async function attempt(action: () => Promise<void>) {
    setError(null)
    setResent(false)
    setBusy(true)
    try {
      await action()
    } catch (err) {
      setError(
        err instanceof SignInError ? err.message : 'Something went wrong. Please try again.',
      )
    } finally {
      setBusy(false)
    }
  }

  function submitEmail(e: FormEvent) {
    e.preventDefault()
    void attempt(async () => {
      await onSend(email.trim())
      setCode('')
      setStep('code')
    })
  }

  function submitCode(e: FormEvent) {
    e.preventDefault()
    void attempt(async () => {
      // People paste codes with spaces around or inside them.
      await onVerify(email.trim(), code.replace(/\s/g, ''))
      onClose()
    })
  }

  const errorLine = error && (
    <p className="mt-2 text-sm text-red-600" role="alert">
      {error}
    </p>
  )

  return (
    // Only the first step closes on a stray tap: by the second, a code is on
    // its way and losing the form would waste it.
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6"
      onClick={() => !busy && step === 'email' && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Sign in to sync"
        className="relative w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="pr-8 text-base font-bold text-slate-900">Sign in to sync</h2>

        {step === 'email' ? (
          <form onSubmit={submitEmail} className="mt-3">
            <p className="text-sm text-slate-500">
              Enter your email and we’ll send you a code. No password needed.
            </p>
            <label htmlFor="signin-email" className="mt-4 block text-sm font-medium text-slate-700">
              Email
            </label>
            <input
              id="signin-email"
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={`${INPUT} text-base`}
            />
            {errorLine}
            <button type="submit" disabled={busy || email.trim() === ''} className={PRIMARY}>
              {busy && <SpinnerIcon className="h-4 w-4" aria-hidden />}
              {busy ? 'Sending…' : 'Send me a code'}
            </button>
          </form>
        ) : (
          <form onSubmit={submitCode} className="mt-3">
            <p className="text-sm text-slate-500">
              We emailed a code to{' '}
              <span className="font-medium text-slate-700">{email.trim()}</span>.
            </p>
            <label htmlFor="signin-code" className="mt-4 block text-sm font-medium text-slate-700">
              Code
            </label>
            <input
              id="signin-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className={`${INPUT} text-center text-lg tracking-[0.3em]`}
            />
            {errorLine}
            <p className="text-sm text-fairway-700" role="status">
              {resent && 'A new code is on its way.'}
            </p>
            <button type="submit" disabled={busy || code.trim() === ''} className={PRIMARY}>
              {busy && <SpinnerIcon className="h-4 w-4" aria-hidden />}
              Sign in
            </button>
            <div className="mt-2 flex justify-between">
              <button
                type="button"
                disabled={busy}
                className={LINK}
                onClick={() => {
                  setError(null)
                  setResent(false)
                  setStep('email')
                }}
              >
                Use a different email
              </button>
              <button
                type="button"
                disabled={busy}
                className={LINK}
                onClick={() =>
                  void attempt(async () => {
                    await onSend(email.trim())
                    setCode('')
                    setResent(true)
                  })
                }
              >
                Send a new code
              </button>
            </div>
          </form>
        )}

        {/* Last in the DOM so useDialogFocus lands on the input, not on Close. */}
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          aria-label="Close"
          className="absolute right-2 top-2 rounded-lg p-3 text-slate-500 active:bg-slate-100 disabled:opacity-40"
        >
          <XIcon className="h-5 w-5" aria-hidden />
        </button>
      </div>
    </div>
  )
}
