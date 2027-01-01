/**
 * Run before every App Store or Google Play build: `node store/check.mjs`.
 * Fails until the publisher facts are filled in, or if a listing text is over
 * its store's limit.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { status } = spawnSync(
  process.execPath,
  [
    path.join(root, 'node_modules/vitest/vitest.mjs'),
    'run',
    'src/features/legal/storeRelease.test.ts',
    'src/features/legal/storeListing.test.ts',
  ],
  { cwd: root, stdio: 'inherit', env: { ...process.env, GOLFTRAX_STORE_RELEASE: '1' } },
)
if (status !== 0) {
  console.error(
    '\nNot ready for a store build. Fill in src/features/legal/publisher.ts, or fix the listing text named above.',
  )
}
process.exit(status ?? 1)
