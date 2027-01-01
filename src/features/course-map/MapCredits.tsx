/** Required wherever outlines or heights are shown. */
export function MapCredits({ year }: { year: number | null }) {
  return (
    <p className="text-[11px] leading-snug text-slate-500">
      Course outlines{' '}
      <a
        href="https://www.openstreetmap.org/copyright"
        target="_blank"
        rel="noreferrer"
        className="underline"
      >
        © OpenStreetMap contributors (ODbL)
      </a>
      . Heights: USGS 3DEP{year ? `, ${year} survey` : ''}.
    </p>
  )
}
