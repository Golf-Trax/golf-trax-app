/**
 * Another tab can sign somebody else in while this one still shows, and syncs for,
 * the account before. The sign-in is shared, so a token asked for then is theirs.
 */
import { decodeJwt } from '@/auth/jwt'
import { accountReady, isSignedIn } from '@/db/accountRepo'
import type { GetToken } from './syncClient'

/**
 * A token that is certainly `userId`'s, or null. The account is looked up after the
 * token arrives: a sign-in stores who it is before its tokens, so a token of the
 * next person's can't be seen while the last one still looks signed in.
 */
export async function tokenFor(userId: string, getToken: GetToken): Promise<string | null> {
  const token = await getToken()
  if (!token) return null
  const { sub } = decodeJwt(token)
  if (sub !== undefined && sub !== userId) return null
  await accountReady()
  return (await isSignedIn(userId)) ? token : null
}
