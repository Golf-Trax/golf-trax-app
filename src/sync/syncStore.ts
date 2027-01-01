/**
 * Small store for user-facing sync status (PHASE2.md §7). Kept separate from the
 * engine so any component (Settings today) can subscribe without importing the
 * Dexie/network code.
 */
import { create } from 'zustand'

export type SyncStatus =
  | 'signed-out' // configured but not signed in
  | 'syncing'
  | 'synced'
  | 'offline' // no connectivity; will sync later
  | 'paused' // signed in but no valid token (expired offline)
  | 'error'
  | 'stopped' // an account deletion was started and hasn't finished

interface SyncStore {
  status: SyncStatus
  /** ms-epoch of the last successful sync, or null. */
  lastSyncedAt: number | null
  /** One-off account news for Settings, e.g. that the account was deleted. */
  notice: string | null
  setStatus: (status: SyncStatus) => void
  setNotice: (notice: string | null) => void
  markSynced: (at: number) => void
}

export const useSyncStore = create<SyncStore>((set) => ({
  status: 'signed-out',
  lastSyncedAt: null,
  notice: null,
  setStatus: (status) => set({ status }),
  setNotice: (notice) => set({ notice }),
  markSynced: (at) => set({ status: 'synced', lastSyncedAt: at }),
}))
