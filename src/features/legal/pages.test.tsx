import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server'
import { describe, expect, it } from 'vitest'
import { AuthContext, INERT, type AuthValue } from '@/auth/authContext'
import { NAVIGATION_FALLBACK_DENYLIST } from '@/pwa/navigationDenylist'
import { DeleteAccountPage } from './DeleteAccountPage'
import { PrivacyPage } from './PrivacyPage'
import type { Publisher } from './publisher'
import { SupportPage } from './SupportPage'

const MISSING: Publisher = { legalName: null, contactEmail: null, providerTermsConfirmed: null }
const STAND_INS: Publisher = { ...MISSING, legalName: '[legal name]', contactEmail: 'TODO' }
const REAL: Publisher = {
  legalName: 'Fairway Software LLC',
  contactEmail: 'help@golftrax.app',
  providerTermsConfirmed: true,
}

const PAGES = {
  privacy: { path: '/privacy', Page: PrivacyPage },
  delete: { path: '/delete-account', Page: DeleteAccountPage },
  support: { path: '/support', Page: SupportPage },
}

function html(page: keyof typeof PAGES, publisher: Publisher, auth: Partial<AuthValue> = {}) {
  const { Page } = PAGES[page]
  return renderToStaticMarkup(
    <StaticRouter location="/">
      <AuthContext.Provider value={{ ...INERT, ...auth }}>
        <Page publisher={publisher} />
      </AuthContext.Provider>
    </StaticRouter>,
  )
}

describe.each(['privacy', 'delete', 'support'] as const)('%s page', (page) => {
  it('leaves out every line that needs a missing fact', () => {
    for (const publisher of [MISSING, STAND_INS]) {
      const text = html(page, publisher)
      expect(text).not.toMatch(/mailto:|published by|email us|legal name|TODO|null|undefined/i)
    }
    expect(html(page, STAND_INS)).toBe(html(page, MISSING))
  })

  it('prints the facts once they are real', () => {
    const text = html(page, REAL)
    expect(text).toContain('published by Fairway Software LLC')
    expect(text).toContain('mailto:help@golftrax.app')
  })

  it('is served by the app shell, with or without a service worker', () => {
    const { path } = PAGES[page]
    expect(NAVIGATION_FALLBACK_DENYLIST.some((re) => re.test(path))).toBe(false)
  })
})

describe('privacy page', () => {
  it('speaks for the providers only once their terms are confirmed', () => {
    expect(html('privacy', REAL)).toContain('same or equal protection')
    const unconfirmed = { ...REAL, providerTermsConfirmed: null }
    expect(html('privacy', unconfirmed)).not.toContain('equal protection')
  })
})

describe('delete page', () => {
  const on = { isConfigured: true }

  it('offers what the sign-in state allows', () => {
    expect(html('delete', MISSING)).toContain('Sign-in isn’t available right now')
    expect(html('delete', MISSING, { ...on, isLoading: true })).toContain('Checking whether')
    expect(html('delete', MISSING, on)).toContain('Sign in to delete')

    const signedIn = { ...on, isAuthenticated: true, userId: 'email|1', email: 'a@b.test' }
    expect(html('delete', MISSING, signedIn)).toContain('a@b.test')
    expect(html('delete', MISSING, signedIn)).not.toContain('Sign in to delete')
    expect(html('delete', MISSING, { ...signedIn, needsSignIn: true })).toContain('Sign in to delete')
  })
})
