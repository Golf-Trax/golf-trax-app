/** Says nothing of whose they are or what is in them (PHASE2.md §11.5). */
export function hiddenRoundsNotice(count: number): string | null {
  if (count === 0) return null
  return count === 1
    ? '1 round on this device belongs to another account. It will appear when that person signs in.'
    : `${count} rounds on this device belong to another account. They will appear when that person signs in.`
}
