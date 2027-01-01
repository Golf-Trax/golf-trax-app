/** Dates from imports and the cloud are only known to be strings. */
export function isDate(text: unknown): text is string {
  return typeof text === 'string' && !Number.isNaN(Date.parse(text))
}

/** `text`, or a date that sorts before any other. */
export const sortableDate = (text: unknown): string => (isDate(text) ? text : '')

/** The latest of the given dates that are dates, in ISO form. */
export function latestDate(dates: unknown[]): string | undefined {
  return dates
    .filter(isDate)
    .map((d) => new Date(d).toISOString())
    .sort()
    .at(-1)
}
