// Plays a round on an Android emulator and cuts its power part way, more than once.
// Killing the emulator with SIGKILL is a flat battery to the phone inside it: nothing
// gets to finish or flush. After each restart every score must be there.
//
//   node android/e2e/power-cut.mjs <avd name> <phone.apk> <folder for screenshots>
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { entryFor, Page, PageStuck, sleep, startRound, until } from './webview.mjs'

const [avd, apk, shots] = process.argv.slice(2)
const APP = 'app.golftrax'
const SERIAL = 'emulator-5554'
const DEVTOOLS = 9333
mkdirSync(shots, { recursive: true })

const adbRaw = (...args) =>
  execFileSync('adb', ['-s', SERIAL, ...args], { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })
const adb = (...args) => adbRaw(...args).toString().trim()
const screenshot = (name) =>
  writeFileSync(path.join(shots, `${name}.png`), adbRaw('exec-out', 'screencap', '-p'))

let emulator = null

async function powerOn() {
  // Locks left by the last SIGKILL.
  const home = process.env.ANDROID_AVD_HOME ?? path.join(homedir(), '.android/avd')
  const folder = path.join(home, `${avd}.avd`)
  for (const f of readdirSync(folder)) {
    if (f.endsWith('.lock')) rmSync(path.join(folder, f), { recursive: true, force: true })
  }
  // It makes this computer's key, which the device must be given as it starts, or it refuses us.
  execFileSync('adb', ['start-server'], { timeout: 60_000, stdio: 'ignore' })
  // A cold boot each time: a snapshot would bring memory back and prove nothing.
  emulator = spawn(
    `${process.env.ANDROID_HOME}/emulator/emulator`,
    ['-avd', avd, '-port', '5554', '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot', '-gpu', 'swiftshader_indirect'],
    { detached: true, stdio: ['ignore', 'inherit', 'inherit'] },
  )
  await until('the phone to start', () => adb('shell', 'getprop', 'sys.boot_completed') === '1', 300_000)
  await until('the package manager', () => adb('shell', 'pm', 'path', 'android').startsWith('package:'), 60_000)
  // Until then Android says that apps don't exist. It comes a while after "boot completed".
  await until('the phone to unlock its storage', () => adb('shell', 'am', 'get-started-user-state', '0').includes('RUNNING_UNLOCKED'), 120_000)
  // A page on a sleeping screen draws nothing and answers no touches.
  await until('the screen to stay on', () => {
    adb('shell', 'svc', 'power', 'stayon', 'true')
    adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
    adb('shell', 'wm', 'dismiss-keyguard')
    return adb('shell', 'dumpsys', 'power').includes('mWakefulness=Awake')
  })
  await settle()
}

/**
 * On a slow machine Android's own apps can stop responding after a cold boot, and the box
 * that says so takes the Back press. Answer "Wait" for theirs; one about ours is a failure.
 */
function noBoxInTheWay() {
  const stuck = /mCurrentFocus=.*Application Not Responding: ([\w.]+)/.exec(adb('shell', 'dumpsys', 'window'))?.[1]
  if (!stuck) return true
  if (stuck === APP) throw new PageStuck('GolfTrax stopped responding')
  console.log(`${stuck} stopped responding; waiting for it`)
  adb('shell', 'uiautomator', 'dump', '/sdcard/window.xml')
  const wait = /resource-id="android:id\/aerr_wait"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(
    adb('shell', 'cat', '/sdcard/window.xml'),
  )
  if (wait) {
    const [left, top, right, bottom] = wait.slice(1).map(Number)
    adb('shell', 'input', 'tap', String((left + right) >> 1), String((top + bottom) >> 1))
  }
  return false
}

/**
 * Android works on for minutes after "boot completed", and can restart the screen of an app
 * opened meanwhile. Nobody plays golf in those minutes, so wait until the processor is half idle.
 */
async function settle() {
  const began = Date.now()
  let last = 'not measured'
  const times = () => adb('shell', 'head', '-1', '/proc/stat').split(/\s+/).slice(1).map(Number)
  await until('the phone to settle', async () => {
    const before = times()
    await sleep(4000)
    const spent = times().map((t, i) => t - before[i])
    const idle = (spent[3] + spent[4]) / spent.slice(0, 8).reduce((a, b) => a + b, 0)
    last = `${Math.round(idle * 100)}% idle`
    return noBoxInTheWay() && idle >= 0.5
  }, 180_000).catch((err) => console.log(`${err.message}; playing on regardless`))
  console.log(`The phone is ${last} after ${Math.round((Date.now() - began) / 1000)} s`)
}

/** SIGKILL for the whole process group: the launcher and the machine it runs. */
async function cutPower() {
  const gone = new Promise((done) => emulator.once('exit', done))
  process.kill(-emulator.pid, 'SIGKILL')
  await gone
  emulator = null
  await until('adb to notice', () => {
    try {
      return adb('get-state') !== 'device'
    } catch {
      return true
    }
  })
}

async function openApp() {
  await until('the app to be installed', () => adb('shell', 'pm', 'path', APP).startsWith('package:'), 60_000)
  await until('the app to open', () => /Status: ok/.test(adb('shell', 'am', 'start', '-W', '-n', `${APP}/.MainActivity`)), 60_000)
  const pid = await until('the app to run', () => adb('shell', 'pidof', APP))
  adb('forward', `tcp:${DEVTOOLS}`, `localabstract:webview_devtools_remote_${pid}`)
  const page = await Page.attach(DEVTOOLS)
  await page.sees('GolfTrax', 60_000)
  return page
}

/** What each hole should hold once the first `count` are entered. */
const expected = (count) =>
  Array.from({ length: 18 }, (_, i) => (i < count ? entryFor(i + 1).stored : [null, null, null]))

async function enterHoles(page, from, to) {
  for (let hole = from; hole <= to; hole++) {
    const { label, stored } = entryFor(hole)
    await page.sees('Keypad')
    await page.tap(label)
    await until(`hole ${hole} to be stored`, async () => {
      const round = await page.storedRound()
      return JSON.stringify(round.holes[hole - 1]) === JSON.stringify(stored)
    })
  }
}

async function pressBack() {
  await until('other apps to stop asking for attention', noBoxInTheWay, 90_000)
  adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
}

/** Another app's screen opens over ours, and Back closes it. */
async function leavesAppAndReturns(what, shot) {
  const ours = () =>
    /ResumedActivity.*/.exec(adb('shell', 'dumpsys', 'activity', 'activities'))?.[0].includes(`${APP}/`)
  await until(what, () => ours() === false)
  await sleep(2000) // Let it finish sliding in.
  screenshot(shot)
  await pressBack()
  await until(`${what} to close`, ours)
}

try {
  await powerOn()
  adb('install', '-r', apk)
  // The installation is not on trial. Nothing is synced from here on.
  adb('shell', 'sync')
  let page = await openApp()
  screenshot('phone-1-home')
  await startRound(page)
  screenshot('phone-2-first-hole')

  let entered = 0
  for (const upTo of [4, 11]) {
    await enterHoles(page, entered + 1, upTo)
    entered = upTo
    await cutPower()
    page.close()
    console.log(`Power cut after hole ${upTo}`)

    await powerOn()
    page = await openApp()
    await page.sees(`thru ${upTo}/18`)
    assert.deepEqual((await page.storedRound()).holes, expected(upTo))
    screenshot(`phone-3-after-power-cut-${upTo}`)
    console.log(`All ${upTo} holes are there`)
    await page.tap('Power Cut Links')
  }

  // Android's back button leaves the round without harming it.
  await page.sees('Keypad')
  await pressBack()
  await page.sees('Resume')
  await page.tap('Power Cut Links')

  await enterHoles(page, entered + 1, 18)
  await page.tap('Review & Finish')
  await page.tap('Save round')
  await until('the round to be finished', async () => (await page.storedRound()).status === 'complete')
  screenshot('phone-4-finished')
  console.log('The round is finished')
  // The vault's own copy is the only one the next step leaves.
  await until('the vault to hold the finished round', () =>
    adb('shell', `run-as ${APP} sh -c 'cat files/vault/*.txt'`).includes('"status":"complete"'),
  )
  page.close()

  // The web view's database is lost altogether: the vault brings the round back.
  adb('shell', 'am', 'force-stop', APP)
  adb('shell', 'run-as', APP, 'rm', '-rf', 'app_webview')
  page = await openApp()
  const round = await until('the round to return from the vault', () => page.storedRound())
  assert.equal(round.status, 'complete')
  assert.deepEqual(round.holes, expected(18))
  screenshot('phone-5-restored-from-vault')
  console.log('All 18 holes came back from the vault')

  // Exporting a backup writes the file and opens the phone's share sheet.
  await page.tap('Settings')
  await page.tap('Export backup')
  const backup = await until('the backup to be written', () =>
    JSON.parse(adb('shell', `run-as ${APP} sh -c 'cat cache/exports/*.json'`)),
  )
  assert.deepEqual(backup.data.rounds.map((r) => r.id), [round.id])
  console.log('The backup file has the round')
  await leavesAppAndReturns('the share sheet', 'phone-6-share-sheet')
  console.log('The share sheet opened and closed')

  // Importing opens the phone's file picker.
  await page.tap('Import backup')
  await leavesAppAndReturns('the file picker', 'phone-7-file-picker')
  await page.sees('Import backup')
  page.close()
} catch (err) {
  try {
    screenshot('phone-failure')
    const log = adbRaw('logcat', '-d', '-t', '5000').toString()
    writeFileSync(path.join(shots, 'logcat.txt'), log)
    // Asleep, covered by another window, or frozen? The pictures can't be had from everywhere.
    console.log(/mWakefulness=\w+/.exec(adb('shell', 'dumpsys', 'power'))?.[0])
    console.log(/mCurrentFocus=.*/.exec(adb('shell', 'dumpsys', 'window'))?.[0])
    // Why Android ended or restarted our screen, if it did.
    const events = adbRaw('logcat', '-d', '-b', 'events').toString().split('\n')
    console.log(events.filter((l) => /golftrax/.test(l) && /am_|wm_/.test(l)).slice(-60).join('\n'))
    const ours = log.split('\n').filter((l) => /golftrax|chromium|Capacitor|ANR|FATAL|AndroidRuntime/i.test(l))
    console.log(ours.slice(-80).join('\n'))
    const png = adbRaw('exec-out', 'screencap', '-p').toString('base64')
    for (const part of png.match(/.{1,4000}/g)) console.log(`PNG phone-failure ${part}`)
  } catch {
    // The phone may be off; the first error is the one to report.
  }
  throw err
} finally {
  if (emulator) process.kill(-emulator.pid, 'SIGKILL')
}
console.log('Everything passed')
// adb can hold the connections open that the power cuts broke, which would keep Node waiting.
process.exit(0)
