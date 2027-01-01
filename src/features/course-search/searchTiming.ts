/**
 * When a typed query is worth spending a lookup on. Every search sent can cost
 * one of a few dozen supplier calls a day, so the pause has to be longer than
 * the gap between keys of someone typing one-thumbed.
 */
export const DEBOUNCE_MS = 700
export const MIN_QUERY_LENGTH = 3

/** Run `run` once typing settles; returns a cancel, or null for too short a query. */
export function scheduleSearch(query: string, run: () => void): (() => void) | null {
  if (query.trim().length < MIN_QUERY_LENGTH) return null
  const timer = setTimeout(run, DEBOUNCE_MS)
  return () => clearTimeout(timer)
}
