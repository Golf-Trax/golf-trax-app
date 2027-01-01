/**
 * Confirms deleting the account, and stays open until it has happened or the
 * user backs out, so a failure is explained where they can retry it.
 */
import { useEffect, useState } from 'react'
import { useDialogFocus } from '@/components/useDialogFocus'
import { SpinnerIcon } from '@/components/icons'
import type { DeletionResult } from '@/sync/accountDeletion'
import type { LocalRoundsChoice } from '@/sync/deletionIntent'

type Failure = Extract<DeletionResult, { ok: false }>

interface DeleteAccountDialogProps {
  email: string | null
  roundCount: number | undefined
  onDelete: (choice: LocalRoundsChoice) => Promise<DeletionResult>
  onClose: () => void
}

export function DeleteAccountDialog({
  email,
  roundCount,
  onDelete,
  onClose,
}: DeleteAccountDialogProps) {
  const dialogRef = useDialogFocus<HTMLDivElement>()
  const [choice, setChoice] = useState<LocalRoundsChoice>('keep')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, busy])

  async function run(attempt: () => Promise<DeletionResult>) {
    setBusy(true)
    setFailure(null)
    const result = await attempt()
    setBusy(false)
    if (result.ok) onClose()
    else setFailure(result)
  }

  function choose(next: LocalRoundsChoice) {
    setChoice(next)
    // It explains, and would finish with, the choice made before.
    setFailure(null)
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => !busy && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-account-title"
        className="max-h-full w-full max-w-sm overflow-y-auto rounded-2xl bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="delete-account-title" className="text-base font-bold text-slate-900">
          Delete your account?
        </h2>
        <p className="mt-1.5 text-sm text-slate-600">This can’t be undone. It deletes:</p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-slate-600">
          <li>Your sign-in{email && <span className="break-words"> ({email})</span>}</li>
          <li>Your profile and every round synced to your account, from all your devices</li>
          <li>
            Links you shared from this device. Links shared from other devices aren’t tied to your
            account and will keep working.
          </li>
        </ul>

        <fieldset className="mt-4" disabled={busy}>
          <legend className="text-sm font-semibold text-slate-900">
            Rounds on this device{roundCount !== undefined && ` (${roundCount})`}
          </legend>
          <Choice
            checked={choice === 'keep'}
            onSelect={() => choose('keep')}
            label="Keep them"
            detail="They stay here with no copy online. Anyone who uses this device can see them, and the next account to sign in gets them."
          />
          <Choice
            checked={choice === 'erase'}
            onSelect={() => choose('erase')}
            label="Erase them too"
            detail="This includes any round in progress."
          />
        </fieldset>

        {failure && (
          <p className="mt-4 text-sm text-red-700" role="alert">
            {failure.message}
          </p>
        )}
        {failure?.finishHere && (
          <button
            type="button"
            onClick={() => void run(failure.finishHere!)}
            className="mt-3 min-h-[48px] w-full rounded-xl border border-slate-300 bg-white font-semibold text-slate-700 active:bg-slate-50"
          >
            Finish on this device
          </button>
        )}

        <div className="mt-5 flex gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="min-h-[48px] flex-1 rounded-xl border border-slate-300 bg-white font-semibold text-slate-700 active:bg-slate-50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void run(() => onDelete(choice))}
            disabled={busy}
            className="flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-xl bg-red-600 font-semibold text-white active:bg-red-700 disabled:opacity-60"
          >
            {busy && <SpinnerIcon className="h-4 w-4" aria-hidden />}
            {busy ? 'Deleting…' : failure ? 'Try again' : 'Delete account'}
          </button>
        </div>
      </div>
    </div>
  )
}

function Choice({
  checked,
  onSelect,
  label,
  detail,
}: {
  checked: boolean
  onSelect: () => void
  label: string
  detail: string
}) {
  return (
    <label className="mt-2 flex cursor-pointer gap-3 rounded-xl border border-slate-200 p-3 has-[:checked]:border-fairway-700">
      <input
        type="radio"
        name="local-rounds"
        checked={checked}
        onChange={onSelect}
        className="mt-0.5 h-5 w-5 shrink-0 accent-fairway-700"
      />
      <span className="text-sm">
        <span className="block font-medium text-slate-900">{label}</span>
        <span className="block text-slate-500">{detail}</span>
      </span>
    </label>
  )
}
