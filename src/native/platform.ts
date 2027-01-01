/**
 * Which shell the app is running in. Decided from the `window.Capacitor` object
 * the store apps inject before any page script runs, NOT by importing
 * `@capacitor/core`, so the browser bundle carries nothing for a question whose
 * answer there is always "no".
 */
interface CapacitorGlobal {
  isNativePlatform?: () => boolean
  getPlatform?: () => string
}

function capacitor(): CapacitorGlobal | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor
}

/** True inside the App Store / Google Play app; false in any browser or PWA. */
export function isNative(): boolean {
  // The global alone proves nothing: loading @capacitor/core in a browser
  // creates it too, reporting platform "web".
  return capacitor()?.isNativePlatform?.() === true
}

/** The store app's platform, or null in a browser. */
export function nativePlatform(): 'ios' | 'android' | null {
  if (!isNative()) return null
  const platform = capacitor()?.getPlatform?.()
  return platform === 'ios' || platform === 'android' ? platform : null
}
