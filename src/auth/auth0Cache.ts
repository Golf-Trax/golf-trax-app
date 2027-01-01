/**
 * Where the Auth0 SDK keeps its tokens: IndexedDB, through `@/db/accountRepo`,
 * instead of the SDK's own localStorage cache, which a browser killed shortly
 * after signing in or out can lose.
 */
import type { ICache } from '@auth0/auth0-react'
import {
  auth0Keys,
  readAuth0Entry,
  removeAuth0Entry,
  writeAuth0Entry,
} from '@/db/accountRepo'

/** @param returning whether this page load is Auth0 sending someone back from signing in. */
export function createAuth0Cache(returning: boolean): ICache {
  let signingIn = returning
  return {
    async get<T>(key: string): Promise<T | undefined> {
      const text = await readAuth0Entry(key)
      return text === null ? undefined : (JSON.parse(text) as T)
    },
    async set(key, entry) {
      if (await writeAuth0Entry(key, JSON.stringify(entry), signingIn)) signingIn = false
    },
    remove: removeAuth0Entry,
    allKeys: auth0Keys,
  }
}

/** Whether the address is the one Auth0 returns to, with a code to exchange. */
export function isReturnFromAuth0(search: string): boolean {
  const params = new URLSearchParams(search)
  return params.has('state') && params.has('code')
}
