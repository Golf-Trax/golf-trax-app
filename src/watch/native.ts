/**
 * Start-up for the App Store and Google Play builds. Everything that touches
 * Capacitor is reached from here, through one dynamic import in `main.tsx`, so
 * none of it is in the web bundle.
 */
import { App } from '@capacitor/app'
import { clearSharedFiles } from '@/native/share'
import { startVault } from '@/native/vault'
import { WatchBridge } from '@/native/watchBridge'
import { router } from '@/router'
import { startLink } from './link'

/** Android's back button: close what is open, go back, or leave the app running. */
function goBack(canGoBack: boolean): void {
  if (document.querySelector('[role="dialog"]')) {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  } else if (window.location.pathname === '/') {
    void App.minimizeApp()
  } else if (canGoBack) {
    window.history.back()
  } else {
    void router.navigate('/', { replace: true })
  }
}

/**
 * Resolves once lost rounds are back, which must come before the first screen and
 * the first cloud sync. The watch link then starts in the background.
 */
export async function startNative(): Promise<void> {
  void App.addListener('backButton', ({ canGoBack }) => goBack(canGoBack))
  void clearSharedFiles()
  const vault = startVault()
  void vault.restored
    .then(() => startLink(WatchBridge))
    .then((link) => App.addListener('resume', link.resume))
    .catch((err) => console.error('Watch link failed to start', err))
  await vault.restored
}
