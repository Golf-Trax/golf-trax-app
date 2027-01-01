import { isNative } from '@/native/platform'

/**
 * Give the user a JSON file: a download in a browser, the share sheet (which
 * offers saving) in the store apps.
 */
export async function saveTextFile(
  name: string,
  text: string,
): Promise<'downloaded' | 'shared' | 'dismissed'> {
  if (import.meta.env.MODE === 'native' && isNative()) {
    const { shareTextFile } = await import('@/native/share')
    return shareTextFile(name, text)
  }
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
  return 'downloaded'
}
