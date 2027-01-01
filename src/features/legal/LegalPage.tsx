/** The plain reading layout shared by the privacy policy and account deletion page. */
import type { ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChevronLeftIcon } from '@/components/icons'

export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  const navigate = useNavigate()

  // Most people arrive by direct link, with nothing in the app to go back to.
  // The router numbers the history entries it has made, from 0.
  function goBack() {
    const index = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (index > 0) navigate(-1)
    else navigate('/')
  }

  return (
    <div className="pt-safe pb-safe mx-auto min-h-screen w-full max-w-xl px-5">
      <header className="flex items-center gap-1 pt-3">
        <button
          type="button"
          onClick={goBack}
          aria-label="Back"
          className="-ml-3 flex h-11 w-11 items-center justify-center rounded-full text-slate-500 active:bg-slate-200"
        >
          <ChevronLeftIcon className="h-6 w-6" aria-hidden />
        </button>
        <p className="text-sm font-semibold text-fairway-700">GolfTrax</p>
      </header>
      <main className="pb-12 pt-2 text-base leading-relaxed text-slate-700">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">{title}</h1>
        {children}
      </main>
    </div>
  )
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
      {children}
    </section>
  )
}

export function P({ children }: { children: ReactNode }) {
  return <p className="mt-2">{children}</p>
}

export function List({ children }: { children: ReactNode }) {
  return <ul className="mt-2 list-disc space-y-2 pl-5">{children}</ul>
}

export function Email({ address }: { address: string }) {
  return (
    <a href={`mailto:${address}`} className={`${LINK} break-words`}>
      {address}
    </a>
  )
}

export const LINK = 'font-medium text-fairway-700 underline underline-offset-2'
