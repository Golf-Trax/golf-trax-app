/**
 * The phone half of the try-it page: the app itself, in a frame. Talks to the
 * page around it with the same messages a real phone exchanges with a watch.
 */
import ReactDOM from 'react-dom/client'
import { db } from '@/db/db'
import { buildPhoneMessage, enterHoleScore, onScoresChanged, receiveWatchMessage } from '@/db/scoreRepo'
import { roundFromSeed } from '@/domain/watchLink'
import { router } from '@/router'
import { AppRoot } from '@/AppRoot'
import { SAMPLE_COURSE, SAMPLE_SEED } from './sample'
import '../index.css'

async function seed() {
  await db.rounds.add({ ...roundFromSeed(SAMPLE_SEED, new Date().toISOString()), date: new Date().toISOString() })
  await db.courses.put(SAMPLE_COURSE)
  const played: [number, number, 0 | 1 | null][] = [[5, 2, 1], [6, 2, 0], [3, 1, null], [5, 2, 0], [4, 1, 1]]
  for (const [i, [score, putts, fairway]] of played.entries()) {
    await enterHoleScore(SAMPLE_SEED.id, i + 1, { score, putts, fairway })
  }
}

async function main() {
  if (!localStorage.getItem('golftrax.entryMode')) localStorage.setItem('golftrax.entryMode', 'one-tap')
  const fresh = location.hash === '#fresh'
  if (fresh) await db.delete().then(() => db.open())
  if ((await db.rounds.count()) === 0) await seed()

  // Newest wins, one at a time, so a slow build can't post an old message last.
  let wanted = false
  let busy = false
  async function publish() {
    wanted = true
    if (busy) return
    busy = true
    while (wanted) {
      wanted = false
      parent.postMessage({ from: 'phone', message: JSON.stringify(await buildPhoneMessage(null)) }, '*')
    }
    busy = false
  }
  onScoresChanged(() => void publish())
  window.addEventListener('message', (e) => {
    if (e.source !== parent || typeof e.data?.message !== 'string') return
    void receiveWatchMessage(e.data.message).then(publish)
  })

  const open = (await db.rounds.where('status').equals('draft').toArray())[0]
  if (open) await router.navigate(`/round/${open.id}`)
  ReactDOM.createRoot(document.getElementById('root')!).render(<AppRoot />)
  void publish()
}
void main()
