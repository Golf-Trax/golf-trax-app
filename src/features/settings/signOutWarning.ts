import type { SignOutCheck } from '@/sync/signOut'

export interface SignOutWarning {
  title: string
  message: string
  confirmLabel: string
}

/** What signing out would cost and how to avoid it, or null if it costs nothing. */
export function signOutWarning(
  { unsaved, refused, inProgress, unsentDeletes, refusedDeletes, erases }: SignOutCheck,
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
      `${refused} finished ${one ? 'round' : 'rounds'} can’t be fully saved to your account, because our server didn’t accept ${one ? 'it' : 'them'}. Signing out deletes what’s missing for good. To keep a copy, use “Export backup” in Settings first.`,
    )
  }
  const deleted = (n: number) =>
    `${n} ${n === 1 ? 'round' : 'rounds'} you deleted ${n === 1 ? 'is' : 'are'} still in your account`
  const comesBack = (n: number) =>
    `If you sign out now, ${n === 1 ? 'it comes' : 'they come'} back when you sign in again.`
  if (unsentDeletes > 0) {
    parts.push(
      `${deleted(unsentDeletes)}. ${comesBack(unsentDeletes)} To finish deleting ${unsentDeletes === 1 ? 'it' : 'them'}, ${needsSignIn ? 'sign in again' : 'connect to the internet'} first.`,
    )
  }
  if (refusedDeletes > 0) {
    parts.push(
      `${deleted(refusedDeletes)}, because our server didn’t accept the deletion. ${comesBack(refusedDeletes)} You could then delete ${refusedDeletes === 1 ? 'it' : 'them'} again.`,
    )
  }
  if (parts.length === 0) return null
  return {
    title:
      unsaved + refused > 0
        ? 'Sign out and lose rounds?'
        : inProgress === 0
          ? 'Sign out with a deletion unfinished?'
          : inProgress === 1
            ? 'Sign out and lose the round in progress?'
            : 'Sign out and lose the rounds in progress?',
    message: parts.join(' '),
    confirmLabel: 'Sign out anyway',
  }
}
