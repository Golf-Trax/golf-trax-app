import { describe, expect, it } from 'vitest'
import { missingFacts, publicFacts } from './publisher'

const providerTermsConfirmed = null

describe('publisher facts', () => {
  it('reports everything that is missing', () => {
    expect(missingFacts({ legalName: null, contactEmail: null, providerTermsConfirmed: null })).toEqual(
      ['legalName', 'contactEmail', 'providerTermsConfirmed'],
    )
    const blank = { legalName: 'Fairway Software LLC', contactEmail: '  ', providerTermsConfirmed }
    expect(missingFacts({ ...blank, providerTermsConfirmed: true })).toEqual(['contactEmail'])
  })

  it('accepts real values, trimmed', () => {
    const facts = {
      legalName: ' Fairway Software LLC ',
      contactEmail: 'help@golftrax.app',
      providerTermsConfirmed: true,
    } as const
    expect(missingFacts(facts)).toEqual([])
    expect(publicFacts(facts).legalName).toBe('Fairway Software LLC')
  })

  it.each(['TODO', '[legal name]', 'Your Company', '<name>', 'TBD'])(
    'never prints the stand-in %s',
    (legalName) => {
      expect(publicFacts({ legalName, contactEmail: null, providerTermsConfirmed }).legalName).toBeNull()
    },
  )

  it.each(['help', 'help@', 'help@golftrax', 'you@example.com', 'a b@golftrax.app'])(
    'rejects %s as a contact address',
    (contactEmail) => {
      expect(publicFacts({ legalName: null, contactEmail, providerTermsConfirmed }).contactEmail).toBeNull()
    },
  )
})
