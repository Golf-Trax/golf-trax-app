import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { db } from '@/db/db'
import { forgetAccount, stopSync } from '@/sync/controller'
import { signInAs } from '@/test/account'
import { followAccount } from './followAccount'

const A = 'email|a'
const B = 'email|b'
let page: { isLoading: boolean; userId: string | null }
const reload = vi.fn()
let follower: ReturnType<typeof followAccount>
const pause = () => new Promise((done) => setTimeout(done, 60))
async function start(isLoading: boolean, userId: string | null) {
  page = { isLoading, userId }
  follower = followAccount(() => page, reload)
  await pause()
}

beforeEach(async () => {
  reload.mockReset()
  await db.linkState.clear()
})
afterEach(() => {
  follower.stop()
  forgetAccount(A)
})

it('reloads a page still showing somebody when another tab signs someone else in', async () => {
  await signInAs(A)
  await start(false, A)
  expect(reload).not.toHaveBeenCalled()
  await signInAs(B)
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
})

it('reloads a page when another tab signs out, or signs in where nobody was', async () => {
  await signInAs(A)
  await start(false, A)
  await db.linkState.delete('account')
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
  follower.stop()
  await start(false, null)
  await signInAs(A)
  await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2))
})

it('leaves the page that is itself signing in or out alone', async () => {
  await signInAs(A)
  await start(true, null) // back from Auth0, exchanging the code
  await db.linkState.delete('account')
  await pause()
  await signInAs(B)
  await pause()
  page = { isLoading: false, userId: B }
  follower.check()
  await pause()
  stopSync(B)
  await db.linkState.delete('account')
  await pause()
  forgetAccount(B)
  expect(reload).not.toHaveBeenCalled()
})

it('never reloads over a mismatch it started with, which would repeat for ever', async () => {
  await signInAs(B)
  await start(false, A)
  follower.check()
  await pause()
  expect(reload).not.toHaveBeenCalled()
})
