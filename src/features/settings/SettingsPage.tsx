import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { countCourses } from '@/db/coursesRepo'
import { countRounds } from '@/db/roundsRepo'
import { exportBackup, importBackup } from '@/db/backup'
import {
  BackupError,
  backupFilename,
  parseBackup,
  type BackupData,
} from '@/domain/backup'
import { getStorageProtection, type StorageProtection } from '@/pwa/persistentStorage'
import { useActiveRound } from '@/store/activeRound'
import { triggerSync } from '@/sync/controller'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { DownloadIcon, SpinnerIcon, UploadIcon } from '@/components/icons'
import { nativePlatform } from '@/native/platform'
import { AccountSection } from './AccountSection'
import { saveTextFile } from './saveTextFile'
import { importMessage } from './importMessage'

/** A staged import awaiting user confirmation (parsed but not yet written). */
interface PendingImport {
  data: BackupData
  fileName: string
  skipped: { courses: number; rounds: number }
}

type Status =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'error'; message: string }
  | { kind: 'success'; message: string }

const PROTECTION_TEXT: Record<StorageProtection, string> = {
  protected:
    'This browser has agreed not to clear GolfTrax data on its own. Clearing site data or losing the device still erases it, so keep a backup.',
  unprotected:
    'This browser has not promised to keep GolfTrax data and may clear it, for example when storage runs low. Keep a backup.',
  unsupported: 'This browser can’t promise to keep GolfTrax data. Keep a backup.',
}

/**
 * Settings — currently the home for local-data backup. Because the MVP stores
 * everything on-device, an export/import pair is the only protection against a
 * cleared browser wiping a user's rounds, and it doubles as the "move to a new
 * device" path until real cloud sync (Phase 2) exists.
 */
export function SettingsPage() {
  const roundCount = useLiveQuery(() => countRounds(), [])
  const courseCount = useLiveQuery(() => countCourses(), [])

  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const [pending, setPending] = useState<PendingImport | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [protection, setProtection] = useState<StorageProtection | null>(null)

  // Re-read when the round count changes: the first round triggers the request.
  useEffect(() => {
    let cancelled = false
    void getStorageProtection().then((state) => {
      if (!cancelled) setProtection(state)
    })
    return () => {
      cancelled = true
    }
  }, [roundCount])

  async function handleExport() {
    setStatus({ kind: 'working' })
    try {
      const backup = await exportBackup()
      const result = await saveTextFile(
        backupFilename(backup.exportedAt),
        JSON.stringify(backup, null, 2),
      )
      if (result === 'dismissed') {
        setStatus({ kind: 'idle' })
        return
      }
      const total = backup.data.rounds.filter((r) => !r.deletedAt).length
      setStatus({
        kind: 'success',
        message:
          result === 'shared'
            ? `Backup of ${total} ${total === 1 ? 'round' : 'rounds'} passed to the app you chose. Check that it’s there.`
            : `Exported ${total} ${total === 1 ? 'round' : 'rounds'} to a backup file.`,
      })
    } catch {
      setStatus({ kind: 'error', message: 'Something went wrong creating the backup.' })
    }
  }

  async function handleFileChosen(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    // Reset the input so choosing the same file again re-triggers onChange.
    e.target.value = ''
    if (!file) return
    setStatus({ kind: 'working' })
    try {
      const text = await file.text()
      const { backup, skipped } = parseBackup(text)
      setPending({ data: backup.data, fileName: file.name, skipped })
      setStatus({ kind: 'idle' })
    } catch (err) {
      const message =
        err instanceof BackupError
          ? err.message
          : "Couldn't read that file. Make sure it's a GolfTrax backup."
      setStatus({ kind: 'error', message })
    }
  }

  async function handleConfirmImport() {
    if (!pending) return
    setStatus({ kind: 'working' })
    const { data, skipped } = pending
    setPending(null)
    try {
      const result = await importBackup(data)
      // Drop the copy held in memory, so the restored one is read afresh.
      useActiveRound.getState().clear()
      triggerSync()
      const message = importMessage(result, skipped.courses + skipped.rounds)
      setStatus({ kind: 'success', message })
    } catch {
      setStatus({ kind: 'error', message: 'Something went wrong importing the backup.' })
    }
  }

  const working = status.kind === 'working'
  const pendingRounds = pending?.data.rounds.filter((r) => !r.deletedAt).length ?? 0
  const pendingCourses = pending?.data.courses.length ?? 0

  return (
    <div className="py-6">
      <h1 className="mb-1 text-2xl font-bold tracking-tight">Settings</h1>
      <p className="mb-6 text-sm text-slate-500">Manage your local data.</p>

      <section aria-labelledby="backup-heading" className="rounded-2xl border border-slate-200 p-4">
        <h2 id="backup-heading" className="text-base font-semibold text-slate-900">
          Backup &amp; restore
        </h2>
        <p className="mt-1 text-sm text-slate-500">
          Your rounds are stored only on this device. Export a backup file to keep them safe or move
          them to another device.
        </p>

        <dl className="mt-4 flex gap-6 text-sm">
          <div>
            <dt className="text-slate-500">Rounds</dt>
            <dd className="text-lg font-semibold text-slate-900">{roundCount ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-slate-500">Courses cached</dt>
            <dd className="text-lg font-semibold text-slate-900">{courseCount ?? '—'}</dd>
          </div>
        </dl>

        <div className="mt-5 flex flex-col gap-3">
          <button
            type="button"
            onClick={handleExport}
            disabled={working}
            className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-fairway-700 px-4 py-3 font-semibold text-white active:bg-fairway-800 disabled:opacity-60"
          >
            <DownloadIcon className="h-5 w-5" aria-hidden />
            Export backup
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={working}
            className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-3 font-semibold text-slate-700 active:bg-slate-50 disabled:opacity-60"
          >
            <UploadIcon className="h-5 w-5" aria-hidden />
            Import backup
          </button>
          <input
            ref={fileInputRef}
            type="file"
            // Android greys out a backup whose app doesn't label it as JSON (mail and
            // cloud drives often don't), so show every file there; parseBackup checks it.
            accept={nativePlatform() === 'android' ? undefined : 'application/json,.json'}
            className="sr-only"
            onChange={handleFileChosen}
            aria-hidden
            tabIndex={-1}
          />
        </div>

        <div aria-live="polite" className="mt-3 min-h-[1.25rem] text-sm">
          {working && (
            <span className="flex items-center gap-2 text-slate-500">
              <SpinnerIcon className="h-4 w-4" aria-hidden />
              Working…
            </span>
          )}
          {status.kind === 'success' && <span className="text-fairway-700">{status.message}</span>}
          {status.kind === 'error' && (
            <span className="text-red-600" role="alert">
              {status.message}
            </span>
          )}
        </div>

        <p className="mt-4 text-xs text-slate-500">
          Importing merges the backup into this device. Missing rounds come back, including deleted
          ones, and a newer copy in the backup updates yours. Newer or saved data on this device is
          kept, and nothing is deleted.
        </p>
      </section>

      {protection && !nativePlatform() && (
        <section
          aria-labelledby="storage-heading"
          className="mt-4 rounded-2xl border border-slate-200 p-4"
        >
          <h2 id="storage-heading" className="text-base font-semibold text-slate-900">
            Storage
          </h2>
          <p className="mt-1 text-sm text-slate-500">{PROTECTION_TEXT[protection]}</p>
        </section>
      )}

      <AccountSection />

      <p className="mt-8 flex justify-center gap-6 text-sm">
        <Link to="/support" className="inline-flex h-11 items-center text-slate-600 underline">
          Support
        </Link>
        <Link to="/privacy" className="inline-flex h-11 items-center text-slate-600 underline">
          Privacy policy
        </Link>
      </p>
      <p className="mt-2 text-center text-xs text-slate-400">Version {__APP_VERSION__}</p>

      {pending && (
        <ConfirmDialog
          title="Import this backup?"
          message={`“${pending.fileName}” contains ${pendingRounds} round${
            pendingRounds === 1 ? '' : 's'
          } and ${pendingCourses} course${
            pendingCourses === 1 ? '' : 's'
          }. Missing ones will be added; nothing newer on this device will be replaced.`}
          confirmLabel="Import"
          onConfirm={handleConfirmImport}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  )
}
