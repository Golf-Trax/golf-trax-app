// Drives a page over the Chrome DevTools protocol with real touches. Only Node is
// needed, and it speaks to an Android web view as readily as to desktop Chromium.

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

const NO_ANSWER_MS = 10_000
const STUCK_MS = 5_000

class NoAnswer extends Error {}
export class PageStuck extends Error {}

export async function until(what, check, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs
  let last
  for (;;) {
    try {
      const value = await check()
      if (value) return value
      last = undefined
    } catch (err) {
      if (err instanceof PageStuck) throw err
      last = err
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`, { cause: last })
    await sleep(250)
  }
}

export class Page {
  #port
  #socket
  #next = 1
  #waiting = new Map()

  /** Attach to the app's page behind a DevTools port. */
  static async attach(port) {
    const page = new Page()
    page.#port = port
    await page.#connect()
    return page
  }

  async #connect() {
    const port = this.#port
    const target = await until('a page to drive', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(5000) })
      return (await res.json()).find((t) => t.type === 'page' && /^https?:\/\/localhost/.test(t.url))
    }, 90_000)
    this.#socket = new WebSocket(target.webSocketDebuggerUrl)
    this.#socket.onmessage = ({ data }) => {
      const { id, result, error } = JSON.parse(data)
      const call = this.#waiting.get(id)
      this.#waiting.delete(id)
      if (error) call?.reject(new Error(error.message))
      else call?.resolve(result)
    }
    this.#socket.onclose = () => {
      for (const call of this.#waiting.values()) call.reject(new Error('The page went away'))
      this.#waiting.clear()
    }
    await new Promise((resolve, reject) => {
      this.#socket.onopen = resolve
      this.#socket.onerror = () => reject(new Error('Could not attach to the page'))
    })
  }

  /**
   * A web view that is still starting can leave a DevTools connection dead for good while
   * the page itself is fine. A new connection tells the two apart: the page says how long
   * its longest task took, and a page that was really stuck fails the test.
   */
  async #reconnect() {
    this.#socket.onclose = null
    this.#socket.close()
    await this.#connect()
    const open = await this.#evaluate(() => Math.round(performance.now() / 1000))
    const longest = await this.#evaluate(
      () =>
        new Promise((done) => {
          let most = 0
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) most = Math.max(most, e.duration)
          }).observe({ type: 'longtask', buffered: true })
          setTimeout(() => done(Math.round(most)), 500)
        }),
    )
    console.log(`The DevTools connection had died. On a new one the page answers; it has been open for ${open} s and its longest task took ${longest} ms`)
    if (longest >= STUCK_MS) throw new PageStuck(`The page was stuck for ${longest} ms`)
  }

  close() {
    this.#socket.close()
  }

  #send(method, params = {}) {
    const id = this.#next++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id)
        reject(new NoAnswer(`The page did not answer ${method}`))
      }, NO_ANSWER_MS)
      const settle = (how) => (value) => {
        clearTimeout(timer)
        how(value)
      }
      this.#waiting.set(id, { resolve: settle(resolve), reject: settle(reject) })
      this.#socket.send(JSON.stringify({ id, method, params }))
    })
  }

  /** Only for functions that are safe to run twice: one may be asked again after no answer. */
  async run(fn, ...args) {
    try {
      return await this.#evaluate(fn, ...args)
    } catch (err) {
      if (!(err instanceof NoAnswer)) throw err
      await this.#reconnect()
      return this.#evaluate(fn, ...args)
    }
  }

  async #evaluate(fn, ...args) {
    const { result, exceptionDetails } = await this.#send('Runtime.evaluate', {
      expression: `(${fn})(...${JSON.stringify(args)})`,
      awaitPromise: true,
      returnByValue: true,
    })
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    }
    return result.value
  }

  text() {
    return this.run(() => document.body.innerText)
  }

  sees(text, timeoutMs) {
    return until(`"${text}" on screen`, async () => (await this.text()).includes(text), timeoutMs)
  }

  /** Touch the control with this accessible name: exact, else the one starting with it. */
  async tap(name) {
    // Twice in one place: the keyboard sliding in or out moves everything.
    let before = null
    const settled = async () => {
      const at = await this.#find(name)
      const same = at && before && at.x === before.x && at.y === before.y
      before = at
      return same ? at : null
    }
    const { x, y } = await until(`a control named "${name}"`, settled).catch(async (err) => {
      const text = await this.text().catch(() => '(the page did not answer)')
      throw new Error(`${err.message}. On screen:\n${text}`, { cause: err.cause })
    })
    await this.#send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await this.#send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }

  /** The middle of that control, once it is there and nothing covers it. */
  #find(name) {
    return this.run((wanted) => {
      const nameOf = (el) =>
        (el.getAttribute('aria-label') ?? el.labels?.[0]?.innerText ?? el.innerText).replace(/\s+/g, ' ').trim()
      const all = [...document.querySelectorAll('button, a[href], input')].filter(
        (el) => !el.disabled && el.getClientRects().length > 0,
      )
      const el = all.find((e) => nameOf(e) === wanted) ?? all.find((e) => nameOf(e).startsWith(wanted))
      if (!el) return null
      el.scrollIntoView({ block: 'center', behavior: 'instant' })
      const r = el.getBoundingClientRect()
      const at = { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      const top = document.elementFromPoint(at.x, at.y)
      return top && (el.contains(top) || top.contains(el)) ? at : null
    }, name)
  }

  hideKeyboard() {
    return this.run(() => document.activeElement?.blur())
  }

  /** Type into the field just tapped. On a slow phone it takes focus a while later. */
  async type(text) {
    const value = () =>
      this.run(() => {
        const el = document.activeElement
        return el instanceof HTMLInputElement ? { text: el.value } : null
      })
    await until('a field to type in', value)
    await this.#send('Input.insertText', { text })
    await until(`"${text}" to be typed`, async () => (await value())?.text === text)
  }

  /** The newest round as IndexedDB holds it: [score, putts, fairway hit] for each hole. */
  storedRound() {
    return this.run(async () => {
      const ask = (request) =>
        new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
      const db = await ask(indexedDB.open('golftrax'))
      try {
        const rounds = await ask(db.transaction('rounds').objectStore('rounds').getAll())
        const round = rounds.sort((a, b) => b.date.localeCompare(a.date))[0]
        return (
          round && {
            id: round.id,
            status: round.status,
            holes: round.holes.map((h) => [h.score ?? null, h.putts ?? null, h.fairwayHit ?? null]),
          }
        )
      } finally {
        db.close()
      }
    })
  }
}

/** Start a round by hand, with no network: 18 par fours. */
export async function startRound(page) {
  await page.tap('New Round')
  await page.tap('Or add a course manually')
  await page.tap('Course or club name')
  await page.type('Power Cut Links')
  await page.hideKeyboard()
  await page.tap('Save & continue')
  await page.tap('Default')
  await page.tap('Full 18')
  await page.tap('Start round')
  await page.sees('Keypad')
}

/** A different, legal entry for each hole, so a score on the wrong hole is noticed. */
export function entryFor(hole) {
  const putts = (hole % 3) + 1
  const score = Math.max(4 + (hole % 4), putts + 1)
  const hit = hole % 2 === 0
  return {
    label: `${score}, ${putts} ${putts === 1 ? 'putt' : 'putts'}, fairway ${hit ? 'hit' : 'missed'}`,
    stored: [score, putts, hit],
  }
}
