/** What signing in leaves on disk, for tests of the code that checks who is signed in. */
import { db } from '@/db/db'

export async function signInAs(userId: string): Promise<void> {
  await db.linkState.put({
    id: 'account',
    value: JSON.stringify({ userId, email: `${userId}@test.com` }),
    at: Date.now(),
  })
}
