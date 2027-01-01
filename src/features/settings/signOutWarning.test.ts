import { expect, it } from 'vitest'
import { signOutWarning } from './signOutWarning'

const nothing = {
  unsaved: 0,
  refused: 0,
  inProgress: 0,
  unsentDeletes: 0,
  refusedDeletes: 0,
  erases: false,
}
const warn = (unsaved: number, inProgress: number, needsSignIn = false, refused = 0) =>
  signOutWarning({ ...nothing, unsaved, refused, inProgress }, needsSignIn)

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

it('says a deleted round will come back, not that one would be lost', () => {
  const refused = signOutWarning({ ...nothing, refusedDeletes: 1 }, false)
  expect(refused?.title).toBe('Sign out with a deletion unfinished?')
  expect(refused?.message).toMatch(/^1 round you deleted is still in your account, because our server didn’t accept the deletion.*comes back when you sign in again/)
  expect(refused?.message).not.toMatch(/fully saved|lose|for good|backup|connect/i)
  const unsent = signOutWarning({ ...nothing, unsentDeletes: 2 }, false)
  expect(unsent?.message).toMatch(/^2 rounds you deleted are still in your account.*come back.*connect to the internet first/)
  expect(signOutWarning({ ...nothing, unsentDeletes: 1 }, true)?.message).toMatch(/sign in again first/)
  expect(signOutWarning({ ...nothing, unsaved: 1, refusedDeletes: 1 }, false)?.title).toMatch(/lose/)
})
