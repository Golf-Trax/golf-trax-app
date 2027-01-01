/**
 * The phone's own share sheet, for the store apps. Their web views ignore
 * `<a download>`, and Android's has no `navigator.share`.
 *
 * Imports Capacitor plugins, so load it with `import()` inside an
 * `import.meta.env.MODE === 'native'` branch: that keeps it out of the website.
 */
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { Share, type ShareOptions } from '@capacitor/share'

/**
 * `shared` means an app was chosen. Android never learns what that app then did,
 * so don't tell anyone their file is saved.
 */
export type NativeShareResult = 'shared' | 'dismissed'

/** Must be inside what android/app/src/main/res/xml/file_paths.xml shares. */
const FOLDER = 'exports'

async function present(options: ShareOptions): Promise<NativeShareResult> {
  try {
    await Share.share(options)
    return 'shared'
  } catch (err) {
    // Both platforms report backing out as this error.
    if (err instanceof Error && err.message === 'Share canceled') return 'dismissed'
    throw err
  }
}

export function shareLinkNatively(link: {
  title: string
  text: string
  url: string
}): Promise<NativeShareResult> {
  return present(link)
}

/** Offer a text file to save or send. */
export async function shareTextFile(name: string, text: string): Promise<NativeShareResult> {
  await clearSharedFiles()
  const { uri } = await Filesystem.writeFile({
    path: `${FOLDER}/${name}`,
    data: text,
    directory: Directory.Cache,
    encoding: Encoding.UTF8,
    recursive: true,
  })
  return present({ title: name, files: [uri] })
}

/**
 * Delete files left from earlier shares. Not done straight after sharing, because
 * the receiving app may still be reading; the next launch or share does it.
 */
export async function clearSharedFiles(): Promise<void> {
  await Filesystem.rmdir({ path: FOLDER, directory: Directory.Cache, recursive: true }).catch(
    () => {}, // Usually: nothing was ever shared.
  )
}
