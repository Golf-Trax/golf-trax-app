import { expect, it } from 'vitest'
import { hiddenRoundsNotice } from './hiddenRoundsNotice'

it('says how many rounds wait for someone else, and nothing when none do', () => {
  expect(hiddenRoundsNotice(0)).toBeNull()
  expect(hiddenRoundsNotice(1)).toBe(
    '1 round on this device belongs to another account. It will appear when that person signs in.',
  )
  expect(hiddenRoundsNotice(2)).toContain('2 rounds on this device belong to')
})
