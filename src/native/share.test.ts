import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Round } from '@/db/types'
import { saveTextFile } from '@/features/settings/saveTextFile'
import { shareLink } from '@/features/share/useShare'

const fs = vi.hoisted(() => ({ writeFile: vi.fn(), rmdir: vi.fn() }))
const sheet = vi.hoisted(() => ({ share: vi.fn() }))
vi.mock('@capacitor/filesystem', () => ({
  Filesystem: fs,
  Directory: { Cache: 'CACHE' },
  Encoding: { UTF8: 'utf8' },
}))
vi.mock('@capacitor/share', () => ({ Share: sheet }))

const round = { roundLength: '18', holes: [], courseName: 'Links', vsPar: 0 } as unknown as Round
const LINK = 'https://golftrax.app/r/abc'
const writeText = vi.fn()

function inStoreApp() {
  vi.stubEnv('MODE', 'native')
  vi.stubGlobal('window', { Capacitor: { isNativePlatform: () => true } })
}

beforeEach(() => {
  vi.resetAllMocks()
  fs.rmdir.mockRejectedValue(new Error('no such folder'))
  fs.writeFile.mockImplementation(({ path }: { path: string }) =>
    Promise.resolve({ uri: `file:///cache/${path}` }),
  )
  sheet.share.mockResolvedValue({ activityType: '' })
  vi.stubGlobal('navigator', { clipboard: { writeText } })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('exporting a file from a store app', () => {
  beforeEach(inStoreApp)

  it('writes the text, then offers that file', async () => {
    await expect(saveTextFile('backup.json', '{"é":1}')).resolves.toBe('shared')
    expect(fs.writeFile).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'exports/backup.json',
        data: '{"é":1}',
        directory: 'CACHE',
        encoding: 'utf8',
      }),
    )
    expect(sheet.share).toHaveBeenCalledWith(
      expect.objectContaining({ files: ['file:///cache/exports/backup.json'] }),
    )
  })

  it('clears earlier exports first', async () => {
    fs.rmdir.mockResolvedValue(undefined)
    await saveTextFile('backup.json', '{}')
    expect(fs.rmdir).toHaveBeenCalledWith(expect.objectContaining({ path: 'exports', directory: 'CACHE' }))
    expect(fs.rmdir.mock.invocationCallOrder[0]).toBeLessThan(
      fs.writeFile.mock.invocationCallOrder[0]!,
    )
  })

  it('tells backing out from failing', async () => {
    sheet.share.mockRejectedValueOnce(new Error('Share canceled'))
    await expect(saveTextFile('b.json', '{}')).resolves.toBe('dismissed')
    sheet.share.mockRejectedValueOnce(new Error('no file provider'))
    await expect(saveTextFile('b.json', '{}')).rejects.toThrow('no file provider')
    fs.writeFile.mockRejectedValueOnce(new Error('disk full'))
    await expect(saveTextFile('b.json', '{}')).rejects.toThrow('disk full')
  })
})

describe('sharing a round link from a store app', () => {
  beforeEach(inStoreApp)

  it('opens the share sheet with the link', async () => {
    await expect(shareLink(round, LINK)).resolves.toBe('shared')
    expect(sheet.share).toHaveBeenCalledWith(expect.objectContaining({ url: LINK }))
  })

  it('does not copy when the person backed out, but does when the sheet failed', async () => {
    sheet.share.mockRejectedValueOnce(new Error('Share canceled'))
    await expect(shareLink(round, LINK)).resolves.toBe('dismissed')
    expect(writeText).not.toHaveBeenCalled()
    sheet.share.mockRejectedValueOnce(new Error('nothing to share with'))
    await expect(shareLink(round, LINK)).resolves.toBe('copied')
    expect(writeText).toHaveBeenCalledWith(LINK)
  })
})

describe('in a browser', () => {
  it('still downloads the file', async () => {
    const a = { click: vi.fn(), remove: vi.fn(), href: '', download: '' }
    vi.stubGlobal('document', { createElement: () => a, body: { appendChild: vi.fn() } })
    await expect(saveTextFile('backup.json', '{}')).resolves.toBe('downloaded')
    expect(a.download).toBe('backup.json')
    expect(a.href).toMatch(/^blob:/)
    expect(a.click).toHaveBeenCalledOnce()
    expect(fs.writeFile).not.toHaveBeenCalled()
  })

  it('still uses navigator.share for links', async () => {
    const share = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { share, clipboard: { writeText } })
    await expect(shareLink(round, LINK)).resolves.toBe('shared')
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: LINK }))
    expect(sheet.share).not.toHaveBeenCalled()
  })
})

describe('what the native projects must declare', () => {
  const read = (file: string) => readFileSync(path.resolve(__dirname, '../..', file), 'utf-8')

  it('lets Android share the export folder', () => {
    expect(read('android/app/src/main/AndroidManifest.xml')).toContain('${applicationId}.fileprovider')
    expect(read('android/app/src/main/res/xml/file_paths.xml')).toContain('path="exports/"')
  })

  it('gives Apple the reason the file plugin needs', () => {
    expect(read('ios/App/App/PrivacyInfo.xcprivacy')).toMatch(
      /NSPrivacyAccessedAPICategoryFileTimestamp[\s\S]*C617\.1/,
    )
  })
})
