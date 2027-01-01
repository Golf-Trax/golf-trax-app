/**
 * Who publishes GolfTrax. THE ONLY PLACE these facts are written: the privacy
 * policy and the account deletion page read them from here.
 *
 * All are missing today. Until they are filled in, the pages leave out every
 * line that needs them, and `node store/check.mjs` (run before a store build)
 * fails. The website build is not affected.
 */
export interface Publisher {
  /** The exact name on the developer accounts, e.g. a registered company. */
  legalName: string | null
  /** A public address someone reads. It is published, so not a personal one. */
  contactEmail: string | null
  /**
   * True once the owner has confirmed that every provider named in the privacy
   * policy must protect data as well as the policy does (App Store guideline
   * 5.1.1(i)). See docs/STORES.md, step 4. Until then the policy doesn't say so.
   */
  providerTermsConfirmed: true | null
}

export const PUBLISHER: Publisher = {
  legalName: null,
  contactEmail: null,
  providerTermsConfirmed: null,
}

const STAND_IN = /\b(todo|tbd|tbc|fixme|placeholder|your|example|changeme|xxx+)\b|[<>[\]{}]/i
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

/** The facts fit to print: blanks, stand-ins and malformed addresses become null. */
export function publicFacts(p: Publisher): Publisher {
  const real = (value: string | null) => {
    const text = value?.trim() ?? ''
    return text === '' || STAND_IN.test(text) ? null : text
  }
  const email = real(p.contactEmail)
  return {
    legalName: real(p.legalName),
    contactEmail: email && EMAIL.test(email) ? email : null,
    providerTermsConfirmed: p.providerTermsConfirmed,
  }
}

/** What still has to be filled in before a store build, by field name. */
export function missingFacts(p: Publisher): (keyof Publisher)[] {
  const facts = publicFacts(p)
  return (Object.keys(facts) as (keyof Publisher)[]).filter((key) => facts[key] === null)
}
