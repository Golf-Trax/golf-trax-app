import type { ImportResult } from '@/db/backup'

const count = (n: number, noun: string) => `${n} ${n === 1 ? noun : `${noun}s`}`

/** What an import did, and what it left out. Names nobody (PHASE2.md §11.5). */
export function importMessage(
  result: Omit<ImportResult, 'keptNewer' | 'unchanged'> &
    Partial<Pick<ImportResult, 'keptNewer' | 'unchanged'>>,
  unreadable: number,
): string {
  const { rounds, courses, keptRounds, keptCourses, keptNewer, unchanged } = result
  const restored = [count(rounds, 'round')]
  if (courses) restored.push(count(courses, 'course'))
  let text = `Restored ${restored.join(' and ')}.`
  if (keptNewer) {
    text += ` Kept ${count(keptNewer, 'newer or saved round')} already on this device.`
  }
  if (unchanged) text += ` ${count(unchanged, 'round')} already up to date.`
  const kept: string[] = []
  if (keptRounds) kept.push(count(keptRounds, 'round'))
  if (keptCourses) kept.push(count(keptCourses, 'course'))
  if (kept.length > 0) {
    const one = keptRounds + keptCourses === 1
    text += ` ${kept.join(' and ')} ${one ? 'wasn’t' : 'weren’t'} restored, because this device is keeping ${one ? 'it' : 'them'} for another account.`
  }
  if (unreadable) text += ` (${unreadable} unreadable record(s) skipped)`
  return text
}
