// A Wear OS emulator to drive: power, touches, what is on screen, and what is stored.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { sleep, until } from './webview.mjs'

const APP = 'app.golftrax'
const ACTIVITY = `${APP}/app.golftrax.wear.MainActivity`
const SERIAL = 'emulator-5554'
/** How long "Saved" stays up, so a slow emulator can be asked what it says. */
const LINGER_MS = 60_000

const tidy = (text) => text.replace(/\s+/g, ' ').trim()

/** uiautomator's XML as a flat list. `label` takes in the words of whatever is inside. */
export function parseScreen(xml) {
  const nodes = []
  const open = []
  for (const [tag, attrs] of xml.matchAll(/<(?:node\b((?:[^>"]|"[^"]*")*)|\/node)>/g)) {
    if (tag === '</node>') {
      open.pop()
      continue
    }
    const read = (name) =>
      (new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1] ?? '')
        .replace(/&#(x?)([0-9a-f]+);/gi, (_, x, n) => String.fromCodePoint(parseInt(n, x ? 16 : 10)))
        .replace(/&(lt|gt|quot|apos);/g, (_, n) => ({ lt: '<', gt: '>', quot: '"', apos: "'" })[n])
        .replace(/&amp;/g, '&')
    const [x1, y1, x2, y2] = (read('bounds').match(/-?\d+/g) ?? [0, 0, 0, 0]).map(Number)
    const own = tidy(read('content-desc') || read('text'))
    const node = { own, label: own, clickable: read('clickable') === 'true', package: read('package'), x1, y1, x2, y2 }
    for (const parent of open) if (own && !parent.own) parent.label = tidy(`${parent.label} ${own}`)
    nodes.push(node)
    if (!attrs.endsWith('/')) open.push(node)
  }
  return nodes
}

/** A raw `screencap`: width, height, format and colour space, then RGBA. */
export function parsePixels(raw) {
  const width = raw.readUInt32LE(0)
  const height = raw.readUInt32LE(4)
  const start = raw.length - width * height * 4
  if (start < 12 || start > 16) throw new Error(`Not a picture: ${raw.length} bytes for ${width}x${height}`)
  return {
    width,
    height,
    /** 0 is black, 765 is white. */
    light(x, y) {
      const at = start + (Math.round(y) * width + Math.round(x)) * 4
      return raw[at] + raw[at + 1] + raw[at + 2]
    },
  }
}

export const centre = (n) => ({ x: (n.x1 + n.x2) / 2, y: (n.y1 + n.y2) / 2 })

export class Watch {
  #emulator = null
  #shown = []
  width = 0
  density = 0

  /** `fontScale` is the system's text size; 1 is normal. */
  constructor({ avd, shots, scorecore, fontScale = 1 }) {
    Object.assign(this, { avd, shots, scorecore, fontScale })
    mkdirSync(shots, { recursive: true })
  }

  adbRaw(...args) {
    return execFileSync('adb', ['-s', SERIAL, ...args], {
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }

  adb(...args) {
    return this.adbRaw(...args).toString().trim()
  }

  // Power ---------------------------------------------------------------------

  async powerOn() {
    const started = Date.now()
    const home = process.env.ANDROID_AVD_HOME ?? path.join(homedir(), '.android/avd')
    const folder = path.join(home, `${this.avd}.avd`)
    // Locks left by the last SIGKILL.
    for (const f of readdirSync(folder)) {
      if (f.endsWith('.lock')) rmSync(path.join(folder, f), { recursive: true, force: true })
    }
    // It makes this computer's key, which the watch must be given as it starts, or it refuses us.
    execFileSync('adb', ['start-server'], { timeout: 60_000, stdio: 'ignore' })
    // A cold boot each time: a snapshot would bring memory back and prove nothing.
    this.#emulator = spawn(
      `${process.env.ANDROID_HOME}/emulator/emulator`,
      ['-avd', this.avd, '-port', '5554', '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot', '-gpu', 'swiftshader_indirect'],
      { detached: true, stdio: ['ignore', 'inherit', 'inherit'] },
    )
    await until('the watch to start', () => this.adb('shell', 'getprop', 'sys.boot_completed') === '1', 420_000)
    await until('the package manager', () => this.adb('shell', 'pm', 'path', 'android').startsWith('package:'), 60_000)
    await this.#setUp()
    console.log(`Watch on after ${Math.round((Date.now() - started) / 1000)} s`)
  }

  /** Settings are written again on every start, as a power cut may lose them. */
  async #setUp() {
    const size = await until('the screen size', () =>
      /(\d+)x(\d+)/.exec(this.adb('shell', 'wm', 'size').split('\n').at(-1)),
    )
    this.width = Number(size[1])
    this.density = Number(/(\d+)\s*$/.exec(this.adb('shell', 'wm', 'density'))[1]) / 160
    await until('the settings to be taken', () => {
      this.adb('shell', 'svc', 'power', 'stayon', 'true')
      this.linger(true)
      this.adb('shell', 'settings', 'put', 'system', 'font_scale', `${this.fontScale}`)
      return this.adb('shell', 'settings', 'get', 'secure', 'accessibility_interactive_ui_timeout_ms') === `${LINGER_MS}`
    })
  }

  /** The watch's own "time to take action" setting, which the app obeys. */
  linger(on) {
    for (const kind of ['interactive', 'non_interactive']) {
      this.adb('shell', 'settings', 'put', 'secure', `accessibility_${kind}_ui_timeout_ms`, on ? `${LINGER_MS}` : '0')
    }
  }

  /** SIGKILL for the whole process group, at once: the launcher and the machine it runs. */
  cutPower() {
    const emulator = this.#emulator
    const gone = new Promise((done) => emulator.once('exit', done))
    process.kill(-emulator.pid, 'SIGKILL')
    this.#emulator = null
    this.#shown = []
    return gone.then(() =>
      until('adb to notice', () => {
        try {
          return this.adb('get-state') !== 'device'
        } catch {
          return true
        }
      }),
    )
  }

  off() {
    if (this.#emulator) process.kill(-this.#emulator.pid, 'SIGKILL')
    this.#emulator = null
  }

  // The app -------------------------------------------------------------------

  async install(apk) {
    await until('the app to install', () => this.adb('install', '-r', '-g', apk).includes('Success'), 180_000)
    // The install has to outlive the first power cut. No score exists yet to be helped by this.
    this.adb('shell', 'sync')
  }

  /** Open the app and wait for `ready(nodes)`. Opens it again if the system covers it. */
  async openApp(what, ready) {
    let asked = 0
    return until(what, () => {
      if (Date.now() - asked > 30_000) {
        this.adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
        this.adb('shell', 'am', 'start', '-n', ACTIVITY)
        asked = Date.now()
      }
      const nodes = this.look()
      return nodes.some((n) => n.package === APP) && ready(nodes) && nodes
    }, 180_000)
  }

  /** Hand the app a message from the phone. Returns how it travelled. */
  async phoneSays(message, arrived) {
    const send = (...more) => {
      const out = this.adb(
        'shell', 'am', 'broadcast', '-f', '0x20', '-n', `${APP}/app.golftrax.wear.TestPhoneReceiver`,
        '--es', 'message', Buffer.from(JSON.stringify(message)).toString('base64'), ...more,
      )
      if (!out.includes('data="delivered"')) throw new Error(`The message was not taken: ${out}`)
    }
    try {
      // Play services may still be starting.
      await until('Play services to take the message', () => (send(), true), 60_000)
      try {
        await until('the message to arrive by itself', arrived, 20_000)
        console.log('The message came through Play services by itself, as from a phone')
      } catch {
        // A watch may not be told of what was written on it. Opening the app reads it too.
        this.adb('shell', 'input', 'keyevent', 'KEYCODE_HOME')
        await sleep(2000)
        this.adb('shell', 'am', 'start', '-n', ACTIVITY)
        await until('the message to be read on opening the app', arrived, 45_000)
        console.log('The message came through Play services when the app was opened again')
      }
    } catch (err) {
      console.log(`::warning::Play services did not deliver (${err.message}: ${err.cause?.message ?? ''}). Handing the message to the store directly.`)
      send('--ez', 'direct', 'true')
      await until('the message to arrive', arrived)
    }
  }

  // Looking -------------------------------------------------------------------

  /** Everything on screen now. */
  look() {
    const file = '/data/local/tmp/ui.xml'
    const xml = this.adbRaw('exec-out', `rm -f ${file}; uiautomator dump ${file} >/dev/null 2>&1; cat ${file}`).toString()
    const nodes = parseScreen(xml)
    if (nodes.length === 0) throw new Error(`The screen could not be read: ${xml.slice(0, 200)}`)
    this.#shown = nodes
    // Another app too slow for the emulator. Ours stopping is a failure and stays up.
    const wait = nodes.find((n) => n.own === 'Wait')
    const slow = nodes.find((n) => /isn.t responding/.test(n.own))
    if (wait && slow && !/GolfTrax/.test(slow.own)) {
      console.log(`Closing "${slow.own}"`)
      this.#touch(centre(wait))
      throw new Error(slow.own)
    }
    return nodes
  }

  sees(what, test, timeoutMs = 60_000) {
    return until(what, () => {
      const nodes = this.look()
      return test(nodes) && nodes
    }, timeoutMs)
  }

  seesText(text, timeoutMs) {
    return this.sees(`"${text}" on screen`, (nodes) => nodes.some((n) => n.label.includes(text)), timeoutMs)
  }

  pixels() {
    return parsePixels(this.adbRaw('exec-out', 'screencap'))
  }

  /** Save a picture, and print it: logs can be read where artifacts can't. */
  picture(name) {
    const png = this.adbRaw('exec-out', 'screencap', '-p')
    writeFileSync(path.join(this.shots, `${name}.png`), png)
    console.log(`::group::Picture ${name} (android/e2e/log-pictures.mjs turns this back into a file)`)
    for (const part of png.toString('base64').match(/.{1,4000}/g)) console.log(`PNG ${name} ${part}`)
    console.log('::endgroup::')
  }

  // Touching ------------------------------------------------------------------

  #touch({ x, y }) {
    this.adb('shell', 'input', 'tap', `${Math.round(x)}`, `${Math.round(y)}`)
  }

  tap(node) {
    this.#touch(centre(node))
  }

  /** Touch a point given as parts of the screen's width and height. */
  tapAt(x, y) {
    this.#touch({ x: x * this.width, y: y * this.width })
  }

  /** What `input` needs for a finger that moves (dx, dy) dp from the middle of `node`. */
  strokeFrom(node, dx, dy, ms) {
    const { x, y } = centre(node)
    const to = [x + dx * this.density, y + dy * this.density]
    return ['swipe', ...[x, y, ...to, ms].map((v) => `${Math.round(v)}`)]
  }

  stroke(node, dx, dy, ms = 200) {
    this.adb('shell', 'input', ...this.strokeFrom(node, dx, dy, ms))
  }

  /** Start a touch without waiting for it, to watch the screen meanwhile. */
  startInput(args) {
    spawn('adb', ['-s', SERIAL, 'shell', 'input', ...args], { stdio: 'inherit' })
  }

  /** Drag a list by `dy` dp, slowly so that it stops with the finger. */
  async drag(dy) {
    const middle = this.width / 2
    this.stroke({ x1: middle, x2: middle, y1: middle - (dy * this.density) / 2, y2: middle - (dy * this.density) / 2 }, 0, dy, 900)
    await sleep(500)
  }

  /** Scroll a list until the button starting with `label` is near the middle, then touch it. */
  async tapItem(label) {
    for (let tries = 0; tries < 40; tries++) {
      const nodes = await this.sees('a list', (all) => all.length > 0)
      const item = nodes.find((n) => n.clickable && n.label.startsWith(label))
      const off = item ? (centre(item).y - this.width / 2) / this.density : null
      // The ends of a list can't all reach the middle.
      if (item && Math.abs(off) <= 45) {
        this.tap(item)
        return
      }
      // Look below first, then back up.
      const step = off === null ? (tries < 15 ? 60 : -60) : Math.max(-60, Math.min(60, off))
      await this.drag(-step)
    }
    throw new Error(`No button "${label}"`)
  }

  // Storage -------------------------------------------------------------------

  /**
   * The journal as it is on the watch's disk, read by the same Kotlin core that wrote
   * it: `{ holes, done, conflicts }` plus `device` and `ops`. The app is not asked.
   */
  stored(round) {
    const dir = mkdtempSync(path.join(tmpdir(), 'watch-'))
    try {
      writeFileSync(path.join(dir, 'journal'), this.adbRaw('exec-out', 'run-as', APP, 'cat', 'files/scores/journal'))
      const [card, sent] = execFileSync(
        'java',
        ['-cp', path.join(this.scorecore, 'lib', '*'), 'app.golftrax.scorecore.CliKt', '--dir', dir],
        { input: `${JSON.stringify({ cmd: 'card', round })}\n{"cmd":"publish"}\n`, stdio: ['pipe', 'pipe', 'pipe'] },
      )
        .toString()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      if (!card.holes) throw new Error(`The watch's journal has no such round: ${JSON.stringify(card)}`)
      const message = JSON.parse(sent.message)
      return { ...card, device: message.device, ops: message.rounds.find((r) => r.seed.id === round).ops }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Trouble -------------------------------------------------------------------

  /** Everything worth knowing about a failure, in the log. */
  explain() {
    const attempt = (what, fn) => {
      try {
        fn()
      } catch (err) {
        console.log(`(${what}: ${err.message.split('\n')[0]})`)
      }
    }
    const print = (nodes) => {
      for (const n of nodes) {
        if (n.own || n.clickable) console.log(`  [${n.x1},${n.y1}][${n.x2},${n.y2}]${n.clickable ? ' button' : ''} ${n.package} "${n.label}"`)
      }
    }
    console.log('What the test last read from the screen:')
    print(this.#shown)
    if (!this.#emulator) return
    attempt('screen now', () => {
      const nodes = this.look()
      console.log('What is on screen now:')
      print(nodes)
    })
    attempt('windows', () => console.log(this.adb('shell', 'dumpsys activity activities | grep -E "ResumedActivity|mCurrentFocus"')))
    attempt('picture', () => this.picture('failure'))
    attempt('system log', () => {
      console.log(this.adb('logcat', '-d', '-t', '400', 'GolfTrax:V', 'AndroidRuntime:E', 'ActivityManager:W', 'WearableService:W', '*:S'))
      writeFileSync(path.join(this.shots, 'logcat.txt'), this.adbRaw('logcat', '-d', '-t', '5000'))
    })
  }
}
