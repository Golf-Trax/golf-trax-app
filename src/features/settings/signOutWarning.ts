import type { SignOutCheck } from '@/sync/signOut'

export interface SignOutWarning {
  title: string
  message: string
  confirmLabel: string
}

/** What signing out would cost and how to avoid it, or null if it costs nothing. */
export function signOutWarning(
  { unsaved, refused, inProgress, erases }: SignOutCheck,
  needsSignIn: boolean,
): SignOutWarning | null {
  if (erases) {
    return {
      title: 'Sign out and erase every round here?',
      message:
        'You asked to delete your account and erase the rounds on this device, and we never heard whether the account was deleted. Signing out erases them now.',
      confirmLabel: 'Sign out and erase',
    }
  }
  if (unsaved === 0 && refused === 0 && inProgress === 0) return null
  const parts: string[] = []
  if (inProgress > 0) {
    const one = inProgress === 1
    parts.push(
      `${one ? 'A round is' : `${inProgress} rounds are`} still in progress. Only finished rounds are saved to your account, so signing out deletes ${one ? 'it' : 'them'} for good. To keep ${one ? 'it' : 'them'}, finish ${one ? 'it' : 'them'} first.`,
    )
  }
  if (unsaved > 0) {
    const one = unsaved === 1
    parts.push(
      `${unsaved} finished ${one ? 'round isn’t' : 'rounds aren’t'} fully saved to your account. Signing out deletes what’s missing for good. To save ${one ? 'it' : 'them'}, ${needsSignIn ? 'sign in again' : 'connect to the internet'} first.`,
    )
  }
  if (refused > 0) {
    const one = refused === 1
    parts.push(
      `${refused} finished ${one ? 'round' : 'rounds'} can’t be saved to your account, because our server didn’t accept ${one ? 'it' : 'them'}. Signing out deletes ${one ? 'it' : 'them'} for good. To keep a copy, use “Export backup” in Settings first.`,
    )
  }
  return {
    title:
      unsaved + refused > 0
        ? 'Sign out and lose rounds?'
        : inProgress === 1
          ? 'Sign out and lose the round in progress?'
          : 'Sign out and lose the rounds in progress?',
    message: parts.join(' '),
    confirmLabel: 'Sign out anyway',
  }
}
