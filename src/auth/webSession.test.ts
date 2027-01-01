import { GenericError, TimeoutError } from '@auth0/auth0-spa-js'
import { describe, expect, it, vi } from 'vitest'
import { readToken } from './webSession'

describe('readToken', () => {
  it.each(['invalid_grant', 'missing_refresh_token', 'login_required'])(
    'asks for a new sign-in on %s',
    async (code) => {
      const report = vi.fn()
      const fail = () => Promise.reject(new GenericError(code, 'x'))
      expect(await readToken(fail, report)).toBeNull()
      expect(report.mock.calls).toEqual([[true]])
    },
  )

  it('does not on trouble that passes', async () => {
    const report = vi.fn()
    for (const err of [new TypeError('Failed to fetch'), new TimeoutError(), new GenericError('temporarily_unavailable', 'x'), 'odd', null]) {
      expect(await readToken(() => Promise.reject(err), report)).toBeNull()
    }
    expect(report).not.toHaveBeenCalled()
  })

  it('stops asking once a token arrives', async () => {
    const report = vi.fn()
    expect(await readToken(async () => 'tok', report)).toBe('tok')
    expect(report.mock.calls).toEqual([[false]])
  })
})
