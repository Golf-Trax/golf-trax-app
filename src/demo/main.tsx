/** The try-it page's stage: phone, watch, their batteries and the gap between. */
import { useCallback, useEffect, useRef, useState } from 'react'
import ReactDOM from 'react-dom/client'
import { WatchFace } from './WatchFace'
import {
  activeRound,
  enterOnWatch,
  finishOnWatch,
  loadWatch,
  receiveOnWatch,
  saveWatch,
  watchMessage,
  wipeWatch,
  type WatchState,
} from './watchStore'

// eslint-disable-next-line react-refresh/only-export-components -- entry file
function Stage() {
  const frame = useRef<HTMLIFrameElement>(null)
  const [watch, setWatch] = useState<WatchState>(loadWatch)
  const [linked, setLinked] = useState(true)
  const [phoneOn, setPhoneOn] = useState(true)
  const [watchOn, setWatchOn] = useState(true)
  const [boot, setBoot] = useState(0)
  const [taps, setTaps] = useState(0)
  /** The latest thing the phone said: the OS holds it until the watch can hear. */
  const heard = useRef<string | null>(null)

  const change = useCallback((fn: (s: WatchState) => WatchState) => setWatch((s) => saveWatch(fn(s))), [])
  const connected = linked && phoneOn && watchOn

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || typeof e.data?.message !== 'string') return
      heard.current = e.data.message
      if (connected) change((s) => receiveOnWatch(s, e.data.message))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [connected, change])

  useEffect(() => {
    if (connected && heard.current) change((s) => receiveOnWatch(s, heard.current!))
  }, [connected, change])

  useEffect(() => {
    if (connected && watch.rounds.length) {
      frame.current?.contentWindow?.postMessage({ message: watchMessage(watch) }, '*')
    }
  }, [connected, watch])

  const round = activeRound(watch)
  function restart() {
    wipeWatch()
    heard.current = null
    setWatch({ rounds: [], active: null })
    setLinked(true)
    setPhoneOn(true)
    setWatchOn(true)
    setTaps(0)
    setBoot((b) => b + 1)
  }

  return (
    <div className="stage">
      <div className="device">
        <div className={`phone ${phoneOn ? '' : 'dead'}`}>
          {phoneOn ? (
            <iframe ref={frame} key={boot} title="GolfTrax on a phone" src={boot ? './phone.html#fresh' : './phone.html'} />
          ) : (
            <p>Phone battery is flat</p>
          )}
        </div>
        <button aria-pressed={!phoneOn} onClick={() => setPhoneOn(!phoneOn)}>
          {phoneOn ? 'Kill phone battery' : 'Charge phone'}
        </button>
      </div>

      <div className="between">
        <p className={connected ? 'on' : 'off'} role="status">
          {!phoneOn || !watchOn
            ? `${phoneOn ? 'Watch' : watchOn ? 'Phone' : 'Both'} off`
            : linked
              ? 'Phone and watch in range'
              : 'Out of range: each on its own'}
        </p>
        <button className="main" aria-pressed={!linked} onClick={() => setLinked(!linked)}>
          {linked ? 'Cut the signal' : 'Bring them back together'}
        </button>
        <button onClick={restart}>Start over</button>
      </div>

      <div className="device">
        <div
          className={`watch ${watchOn ? '' : 'dead'}`}
          onPointerDownCapture={(e) => (e.target as HTMLElement).closest('button') && setTaps((t) => t + 1)}
        >
          {!watchOn ? (
            <p className="w-center">Watch battery is flat</p>
          ) : round ? (
            <WatchFace
              key={`${round.seed.id}-${boot}`}
              seed={round.seed}
              ops={round.ops}
              onEnter={(h, entry) => change((s) => enterOnWatch(s, round.seed.id, h, entry))}
              onFinish={() => change((s) => finishOnWatch(s, round.seed.id))}
            />
          ) : (
            <p className="w-center">Start a round on your phone</p>
          )}
        </div>
        <p className="taps">Watch taps: {taps}</p>
        <button aria-pressed={!watchOn} onClick={() => setWatchOn(!watchOn)}>
          {watchOn ? 'Kill watch battery' : 'Charge watch'}
        </button>
      </div>
    </div>
  )
}

ReactDOM.createRoot(document.getElementById('stage')!).render(<Stage />)
