import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { CLOUD_DEVICE } from '@/domain/sync'
import { ConflictNotice } from './ConflictNotice'

it('says when the other score came from another device by way of the cloud', () => {
  const html = renderToStaticMarkup(
    <ConflictNotice
      roundId="r"
      conflicts={[{ hole: 3, field: 'score', values: [4, 5], devices: [CLOUD_DEVICE, 'p-00000001'] }]}
    />,
  )
  expect(html).toContain('Hole 3 score: Other device said 4, phone said 5')
  expect(html).toContain('Use other device: 4')
})
