/** Which score entry this device uses. Stored per device, not per round. */
import { isNative } from '@/native/platform'

export type EntryMode = 'one-tap' | 'keypad'
const KEY = 'golftrax.entryMode'

export function readEntryMode(): EntryMode {
  try {
    const saved = localStorage.getItem(KEY)
    if (saved === 'one-tap' || saved === 'keypad') return saved
  } catch {
    /* storage blocked: use the default */
  }
  return isNative() ? 'one-tap' : 'keypad'
}

export function writeEntryMode(mode: EntryMode): void {
  try {
    localStorage.setItem(KEY, mode)
  } catch {
    /* lasts until the page closes */
  }
}
