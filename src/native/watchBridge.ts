/** The native half of the watch link (docs/MOBILE.md §9). Loaded only in the store apps. */
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'

export interface InboundMessage {
  id: string
  text: string
}

export interface WatchStatus {
  supported: boolean
  paired: boolean
  appInstalled: boolean
  reachable: boolean
}

export interface WatchBridgePlugin {
  publish(options: { message: string }): Promise<void>
  pending(): Promise<{ messages: InboundMessage[] }>
  done(options: { ids: string[] }): Promise<void>
  status(): Promise<WatchStatus>
  addListener(event: 'message', fn: (message: InboundMessage) => void): Promise<PluginListenerHandle>
}

export const WatchBridge = registerPlugin<WatchBridgePlugin>('WatchBridge')
