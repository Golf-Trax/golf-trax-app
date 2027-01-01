/**
 * Where the Auth0 SDK keeps its tokens: IndexedDB, through `@/db/accountRepo`,
 * instead of the SDK's own localStorage cache, which a browser killed shortly
 * after signing in or out can lose.
 */
import type { ICache } from '@auth0/auth0-react'
import {
  accountInAuth0Entry,
  auth0Keys,
  readAuth0Entry,
  removeAuth0Entry,
  writeAuth0Entry,
} from '@/db/accountRepo'

/**
 * Every tab shares what is stored, but each page shows one person, so a page's
 * cache serves only them. If somebody else signs in from another tab, this page
 * finds nothing here, and nothing it writes late is kept.
 *
 * @param returning whether this page load is Auth0 sending someone back from signing in.
 */
export function createAuth0Cache(returning: boolean): ICache {
  let signingIn = returning
  let user: string | null = null
  return {
    async get<T>(key: string): Promise<T | undefined> {
      const { text, userId } = await readAuth0Entry(key)
      user ??= userId
      return text === null || userId !== user ? undefined : (JSON.parse(text) as T)
    },
    async set(key, entry) {
      const text = JSON.stringify(entry)
      const named = accountInAuth0Entry(key, text)?.userId
      const signsIn = signingIn && named !== undefined
      if (!signsIn && named !== undefined && user !== null && named !== user) return
      if (!(await writeAuth0Entry(key, text, user, signsIn))) return
      if (named !== undefined) user = named
      if (signsIn) signingIn = false
    },
    remove: (key) => removeAuth0Entry(key, user),
    allKeys: auth0Keys,
  }
}

/** Whether the address is the one Auth0 returns to, with a code to exchange. */
export function isReturnFromAuth0(search: string): boolean {
  const params = new URLSearchParams(search)
  return params.has('state') && params.has('code')
}
