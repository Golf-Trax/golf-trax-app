/**
 * The phone's end of the watch link: what to send, what to do with what arrives,
 * and when (docs/MOBILE.md §5). The test harness calls `buildMessage` and
 * `receiveMessage` directly, so it exercises exactly what the store apps run.
 */
import { markCoursePlayed } from '@/db/coursesRepo'
import { getRound } from '@/db/roundsRepo'
import {
  buildPhoneMessage,
  onScoresChanged,
  receiveWatchMessage,
  retryKeptMessages,
} from '@/db/scoreRepo'
import type { WatchBridgePlugin } from '@/native/watchBridge'
import { useActiveRound } from '@/store/activeRound'
import { triggerSync } from '@/sync/controller'
import { onRoundStored } from './roundChanges'

export type LinkBridge = Pick<WatchBridgePlugin, 'publish' | 'pending' | 'done' | 'addListener'>

const activeId = () => useActiveRound.getState().round?.id ?? null

/** Everything the watch should know, as text. */
export async function buildMessage(): Promise<string> {
  return JSON.stringify(await buildPhoneMessage(activeId()))
}

/** Take in one message. Once this resolves, its scores are on disk. */
export async function receiveMessage(text: string): Promise<void> {
  const { changed, finished } = await receiveWatchMessage(text)
  // What the summary page does when a round is saved on the phone. None of it
  // may fail the message: the scores are already stored.
  for (const id of finished) {
    try {
      const round = await getRound(id)
      if (round) await markCoursePlayed(round.courseId, new Date(round.date))
    } catch (err) {
      console.error('Failed to mark the course played', err)
    }
  }
  if (changed.length > 0) triggerSync()
}

/** Lets the changes one tap makes share a publish. */
const COALESCE_MS = 20
const RETRY_CAP_MS = 60_000
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

/**
 * Run `job` after each request, one at a time. Requests made while it runs are
 * merged into one further run, and a failed run is repeated, so the last request
 * is always honoured.
 */
export function coalesce(job: () => Promise<void>, wait = sleep) {
  let wanted = false
  let running: Promise<void> | null = null

  async function loop(): Promise<void> {
    let failures = 0
    while (wanted) {
      await wait(failures === 0 ? COALESCE_MS : Math.min(RETRY_CAP_MS, 1000 * 2 ** failures))
      wanted = false
      try {
        await job()
        failures = 0
      } catch (err) {
        console.error('Watch link', err)
        wanted = true
        failures += 1
      }
    }
    running = null
  }

  return {
    request(): void {
      wanted = true
      running ??= loop()
    },
    idle: (): Promise<void> => running ?? Promise.resolve(),
  }
}

export interface Link {
  /** The app came to the foreground: look for messages and send afresh. */
  resume(): void
  /** Resolves when nothing is in progress. */
  idle(): Promise<void>
  stop(): Promise<void>
}

export async function startLink(bridge: LinkBridge, wait = sleep): Promise<Link> {
  const publisher = coalesce(async () => bridge.publish({ message: await buildMessage() }), wait)

  /**
   * Store everything waiting on disk. A message is reported done only after it
   * is stored; one that can't be stored stays for next time and holds up nothing.
   */
  const inbox = coalesce(async () => {
    const { messages } = await bridge.pending()
    for (const { id, text } of messages) {
      try {
        await receiveMessage(text)
      } catch (err) {
        console.error('Watch message kept for later', err)
        continue
      }
      await bridge.done({ ids: [id] })
    }
  }, wait)

  try {
    await retryKeptMessages()
  } catch (err) {
    console.error('Messages from a newer watch app are still waiting', err)
  }

  const stops = [
    onScoresChanged(publisher.request),
    // Cloud pulls, imports and sign-out change rounds without a score entry.
    onRoundStored((_id, table) => {
      if (table === 'rounds') publisher.request()
    }),
    useActiveRound.subscribe((now, before) => {
      if (now.round?.id !== before.round?.id) publisher.request()
    }),
  ]
  // The message is already on disk; reading the whole inbox keeps them in order.
  const listener = await bridge.addListener('message', inbox.request)

  const resume = () => {
    inbox.request()
    publisher.request()
  }
  resume()

  return {
    resume,
    idle: async () => {
      await inbox.idle()
      await publisher.idle()
    },
    stop: async () => {
      stops.forEach((stop) => stop())
      await listener.remove()
    },
  }
}
