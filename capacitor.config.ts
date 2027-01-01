import type { CapacitorConfig } from '@capacitor/cli'

/**
 * The store apps (docs/MOBILE.md). Android: `npm run build:native`, then
 * `npx cap sync android`. The Capacitor CLI needs Node 24 or newer.
 */
const config: CapacitorConfig = {
  appId: 'app.golftrax',
  appName: 'GolfTrax',
  webDir: 'dist-native',
  // Console output reaches the system log in debug builds only.
  loggingBehavior: 'debug',
  backgroundColor: '#f8fafc',
  plugins: {
    SystemBars: {
      // The app is always light, so the clock and battery are drawn dark.
      style: 'LIGHT',
      initialViewportFitValueHint: 'cover',
    },
  },
}

export default config
