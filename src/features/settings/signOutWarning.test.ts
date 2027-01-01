import { expect, it } from 'vitest'
import { signOutWarning } from './signOutWarning'

const warn = (unsaved: number, inProgress: number, needsSignIn = false, refused = 0) =>
  signOutWarning({ unsaved, refused, inProgress, erases: false }, needsSignIn)

it('says nothing when nothing would be lost', () => {
  expect(warn(0, 0)).toBeNull()
})

it('tells someone mid-round to finish it, never to wait for signal', () => {
  const w = warn(0, 1)
  expect(w?.title).toMatch(/round in progress/)
  expect(w?.message).toMatch(/still in progress.*finish it first/)
  expect(w?.message).not.toMatch(/connect|internet|signal|sign in again/i)
})

it('gives each kind its own remedy', () => {
  expect(warn(2, 0)?.message).toMatch(/^2 finished rounds aren’t.*connect to the internet first/)
  expect(warn(1, 0, true)?.message).toMatch(/sign in again first/)
  expect(warn(1, 2)?.message).toMatch(/2 rounds are still in progress.*finish them first\. 1 finished/)
})

it('offers a backup, not a connection, for a round the server refused', () => {
  const w = warn(0, 0, false, 1)
  expect(w?.message).toMatch(/can’t be fully saved to your account.*Export backup/)
  expect(w?.message).not.toMatch(/connect|internet|sign in again/i)
})
