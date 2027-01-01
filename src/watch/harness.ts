/** `npm run build:harness` only: lets a test stand in for the OS (docs/MOBILE.md §8). */
import { buildMessage, receiveMessage } from './link'

declare global {
  interface Window {
    __gtHarness?: {
      publish(): Promise<string>
      receive(message: string): Promise<void>
    }
  }
}

export function installHarness(): void {
  window.__gtHarness = { publish: buildMessage, receive: receiveMessage }
}
