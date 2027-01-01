// Touches the real Wear OS app on an emulator.
//
//   node android/e2e/watch.mjs <test> <avd name> <wear-debug.apk> <folder for screenshots>
//
// Tests:
//   power-cut  Plays a round and cuts the power part way, more than once. Killing the
//              emulator with SIGKILL is a flat battery to the watch inside it: nothing
//              gets to finish or flush. After each cut every score must be on its disk.
//   screens    Opens every main screen, pictures it, and measures what fits and what a
//              finger can hit.
//
// SCORECORE is the folder `:scorecore:installDist` makes, whose core reads the journal.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { centre, Watch } from './watch-device.mjs'
import { sleep, until } from './webview.mjs'

const [test, avd, apk, shots] = process.argv.slice(2)
const scorecore = process.env.SCORECORE ?? path.resolve(import.meta.dirname, '../scorecore/build/install/scorecore')
// Fail now rather than after the emulator has started.
execFileSync('java', ['-version'], { stdio: 'ignore' })
const watch = new Watch({ avd, shots, scorecore })

const ROUND = '5d1f7c1e-3b0a-4c53-9d52-0c8b6f0e7a11'
const PARS = [4, 5, 3, 4, 4, 3, 5, 4, 4, 4, 5, 3, 4, 4, 3, 5, 4, 4]
const putt = (n) => (n === 1 ? '1 putt' : `${n} putts`)
const cellName = (score, putts) => `${score}, ${putt(putts)}`

/** What the phone sends when a round starts. */
function fromPhone(roundLength, ops = []) {
  const all = PARS.map((par, i) => ({ holeNumber: i + 1, par, handicap: i + 1, yardage: { 3: 187, 4: 402, 5: 543 }[par] }))
  const holes = { 18: all, back9: all.slice(9) }[roundLength]
  const seed = {
    id: ROUND, courseId: 'manual-1', courseName: 'Power Cut Links', clubName: 'Power Cut Links',
    gender: 'male', teeName: 'White', roundLength, date: '2027-01-01', holes,
  }
  return { v: 1, kind: 'phone', device: 'p-00c0ffee', sentAt: Date.now(), active: ROUND, rounds: [{ seed, ops }], gone: [] }
}

// Reading the scoring screen ----------------------------------------------------

const isHole = (hole) => (nodes) => nodes.some((n) => new RegExp(`^Hole ${hole}, par .*total`).test(n.own))
const onHole = (hole) => watch.sees(`the scores for hole ${hole}`, isHole(hole))
const cellsOf = (nodes) => nodes.filter((n) => /^\d+, \d putts?$/.test(n.own))
const cellDp = () => watch.width / watch.density / 4

/** The cell, after swiping its row into view if need be. */
async function findCell(hole, score, putts) {
  const name = cellName(score, putts)
  for (let tries = 0; tries < 6; tries++) {
    const nodes = await onHole(hole)
    const cell = nodes.find((n) => n.own === name)
    if (cell) return { cell, nodes }
    const shown = cellsOf(nodes).map((n) => parseInt(n.own))
    const down = score < Math.min(...shown)
    watch.stroke(cellsOf(nodes)[4], 0, down ? cellDp() : -cellDp(), 400)
    await sleep(500)
  }
  throw new Error(`No cell "${name}" on hole ${hole}`)
}

/** The touch that records this entry: a tap, or a flick for the fairway. */
function touchFor(cell, fairway) {
  if (fairway === undefined) return ['tap', ...Object.values(centre(cell)).map((v) => `${Math.round(v)}`)]
  return watch.strokeFrom(cell, fairway ? 34 : -34, 0, 150)
}

const savedText = (hole, { score, putts, fairway }) =>
  `Hole ${hole} saved ${cellName(score, putts)}${fairway === undefined ? '' : `, fairway ${fairway ? 'hit' : 'missed'}`}`

/** The "Saved" screen says exactly what was touched. Then a touch moves on. */
async function confirmAndMoveOn(hole, entry) {
  await watch.seesText(savedText(hole, entry))
  await sleep(500) // It ignores touches for its first 400 ms.
  watch.tapAt(0.5, 0.15) // Anywhere but Undo.
}

async function enter(hole, entry) {
  if (entry.other) {
    await enterByHand(hole, entry)
  } else {
    const { cell } = await findCell(hole, entry.score, entry.putts)
    watch.adb('shell', 'input', ...touchFor(cell, entry.fairway))
  }
  await confirmAndMoveOn(hole, entry)
}

/** Through More and Other score, for what the grid doesn't hold. */
async function enterByHand(hole, entry) {
  await openMore(hole)
  await watch.tapItem('Other score')
  await step('Score', entry.score)
  await step('Putts', entry.putts)
  for (const now of ['Hit', 'Missed'].slice(0, entry.fairway === undefined ? 0 : entry.fairway ? 1 : 2)) {
    await watch.tapItem('Fairway')
    await watch.sees(`Fairway ${now}`, (nodes) => nodes.some((n) => n.label === `Fairway ${now}`))
  }
  await watch.tapItem('Save')
}

async function step(name, wanted) {
  const value = (nodes) => nodes.map((n) => new RegExp(`^${name} (\\d+|blank)$`).exec(n.own)?.[1]).find(Boolean)
  for (let tries = 0; tries < 20; tries++) {
    const before = value(await watch.sees(name, value))
    if (Number(before) === wanted) return
    await watch.tapItem(`${name}, one ${Number(before) > wanted ? 'less' : 'more'}`)
    await watch.sees(`${name} to change from ${before}`, (nodes) => value(nodes) !== before)
  }
  throw new Error(`${name} never reached ${wanted}`)
}

async function openMore(hole) {
  const nodes = await onHole(hole)
  watch.tap(nodes.find((n) => n.clickable && /▾/.test(n.label)))
  await watch.seesText('Other score')
}

// Comparing ---------------------------------------------------------------------

/** Every hole on the watch's disk against what was entered. */
async function compare(when, entries, { done = false, device } = {}) {
  // Asked again only if it can't be read, never because of what it says.
  const stored = await until('the journal', () => watch.stored(ROUND))
  const shown = (h) => [h.score, h.putts, h.fairway].map((v) => v ?? '-').join('/')
  console.log(`Stored ${when}: ${stored.holes.map((h) => `${h.holeNumber}:${shown(h)}`).join(' ')}${stored.done ? ' finished' : ''}`)
  const wrong = stored.holes.flatMap((h) => {
    const wanted = shown(entries.get(h.holeNumber) ?? {})
    return shown(h) === wanted ? [] : `hole ${h.holeNumber} is ${shown(h)}, not ${wanted}`
  })
  assert.equal(stored.holes.length, 18)
  assert(wrong.length === 0, `SCORES LOST OR WRONG ${when}: ${wrong.join('; ')}`)
  assert.deepEqual(stored.conflicts, [])
  assert.equal(stored.done, done)
  // Nothing written twice, and the watch still knows who it is.
  const fields = [...entries.values()].reduce((sum, e) => sum + (e.fairway === undefined ? 2 : 3), done ? 1 : 0)
  assert.equal(stored.ops.length, fields, 'number of entries in the journal')
  if (device) assert.equal(stored.device, device)
  return stored
}

// Test: power cuts ----------------------------------------------------------------

/** A different, legal entry for each hole, so a score on the wrong hole is noticed. */
function planFor(hole) {
  const par = PARS[hole - 1]
  if (hole === 10) return { score: 9, putts: 4, fairway: 0, other: true }
  const score = par + [0, 1, 2, -1][hole % 4]
  const putts = Math.min(((hole * 7) % 5 % 3) + 1, score - 1)
  return { score, putts, fairway: par === 3 ? undefined : [1, 0, undefined][hole % 3] }
}

/**
 * Touch, and cut the power the moment "Saved" can be seen. The screen is watched by
 * its pixels, since reading its words takes the emulator seconds.
 */
async function enterAndCutPower(hole, entry) {
  const { cell, nodes } = await findCell(hole, entry.score, entry.putts)
  // The outer edges of the grid's left and right columns.
  const sides = cellsOf(nodes)
    .filter((n) => !/, 2 putts$/.test(n.own))
    .map((n) => ({ x: / 1 putt$/.test(n.own) ? n.x1 + 6 * watch.density : n.x2 - 6 * watch.density, y: centre(n).y }))
  const middle = watch.width / 2
  /** The grid is lit there, all but impossible scores; "Saved" has only words in the middle. */
  const look = () => {
    const at = Date.now()
    const p = watch.pixels()
    const lit = sides.filter((n) => p.light(n.x, n.y) > 90).length
    let words = 0
    for (let y = middle * 0.5; y < middle * 1.3; y += 2) {
      for (let x = middle * 0.6; x < middle * 1.4; x += 2) if (p.light(x, y) > 600) words++
    }
    return { at, grid: lit >= 4, saved: lit <= 1 && words > 20 }
  }
  const first = look()
  assert(first.grid, 'the scores should be showing before the touch')
  let before = first.at
  watch.startInput(touchFor(cell, entry.fairway))
  for (const end = Date.now() + 60_000; ; ) {
    const now = look()
    if (now.saved) break
    if (now.grid) before = now.at
    if (Date.now() > end) throw new Error(`"Saved" never showed for hole ${hole}`)
  }
  const off = watch.cutPower()
  const late = Date.now() - before
  await off
  console.log(`Power cut at most ${late} ms after "Saved" appeared for hole ${hole}`)
  if (late > 1500) console.log(`::warning::The emulator was slow: that cut came up to ${late} ms after "Saved", not within about a second`)
}

async function powerCut() {
  await watch.powerOn()
  await watch.install(apk)
  await watch.openApp('the waiting screen', (nodes) => nodes.some((n) => n.own === 'No round yet'))
  await watch.phoneSays(fromPhone('18'), () => isHole(1)(watch.look()))

  const entries = new Map()
  let device
  let hole = 1
  // One cut with everything settled, then two at the moment of "Saved".
  for (const [last, atOnce] of [[3, false], [8, true], [13, true]]) {
    for (; hole <= last; hole++) {
      const entry = planFor(hole)
      entries.set(hole, entry)
      if (hole === last && atOnce) await enterAndCutPower(hole, entry)
      else await enter(hole, entry)
    }
    if (!atOnce) {
      await onHole(hole)
      device = (await compare(`before the power cut, ${last} holes in`, entries)).device
      await watch.cutPower()
    }
    await watch.powerOn()
    // Before the app has run, so nothing can have been repaired or fetched again.
    await compare(`after the power cut on hole ${last}`, entries, { device })
    await watch.openApp(`hole ${hole} after the power cut`, isHole(hole))
    await compare('once the app is open again', entries, { device })
  }

  for (; hole <= 18; hole++) {
    entries.set(hole, planFor(hole))
    await enter(hole, planFor(hole))
  }
  await watch.tapItem('Finish round')
  await watch.seesText('Round finished')
  await compare('once finished', entries, { done: true, device })
  await watch.cutPower()
  await watch.powerOn()
  await compare('after a power cut on the finished round', entries, { done: true, device })
  const total = [...entries.values()].reduce((sum, e) => sum + e.score, 0)
  await watch.openApp('the finished card', (nodes) => nodes.some((n) => n.own.startsWith(`${total} (`)))
  console.log(`All 18 holes survived four power cuts, and the card shows ${total}`)
}

// Test: screens -------------------------------------------------------------------

const MIN_TOUCH_DP = 48
const problems = []
const check = (ok, text) => {
  if (!ok) {
    problems.push(text)
    console.log(`::error::${text}`)
  }
}

/** Whether a box with round corners of radius `r` is inside the round screen. */
function insideCircle(n, r) {
  const R = watch.width / 2
  const { x, y } = centre(n)
  const dx = Math.abs(x - R) + (n.x2 - n.x1) / 2 - r
  const dy = Math.abs(y - R) + (n.y2 - n.y1) / 2 - r
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + r <= R + 1
}

/** A screen that doesn't scroll: anything lit at the very rim has been cut off by it. */
function nothingAtTheRim(name) {
  const p = watch.pixels()
  const R = p.width / 2
  let lit = 0
  let inside = 0
  for (let y = 0; y < p.height; y++) {
    for (let x = 0; x < p.width; x++) {
      if (p.light(x, y) <= 60) continue
      if (Math.hypot(x + 0.5 - R, y + 0.5 - R) > R - 1.5) lit++
      else inside++
    }
  }
  check(inside > 200, `${name}: the picture is blank`)
  check(lit === 0, `${name}: ${lit} lit pixels at or past the edge of the round screen`)
}

/** The grid splits its whole area between its cells, so a cell's target is their spacing. */
function gridFits(name, nodes) {
  const cells = cellsOf(nodes)
  check(cells.length === 9, `${name}: ${cells.length} cells, not 9`)
  if (cells.length !== 9) return
  const at = cells.map(centre)
  const wide = (at[1].x - at[0].x) / watch.density
  const high = (at[3].y - at[0].y) / watch.density
  console.log(`${name}: each score is ${wide.toFixed(1)} x ${high.toFixed(1)} dp on a ${(watch.width / watch.density).toFixed(0)} dp screen`)
  check(Math.min(wide, high) >= MIN_TOUCH_DP - 0.5, `${name}: scores are smaller than ${MIN_TOUCH_DP} dp`)
  // Their corners are rounded by a third of their size.
  for (const c of cells) check(insideCircle(c, (c.x2 - c.x1) / 3), `${name}: "${c.own}" leaves the round screen`)
}

const places = (nodes) => nodes.map((n) => `${n.label}${n.y1}`).join()

/**
 * A text's box is as wide as its column, so judge a single line by about what its
 * letters fill. The pictures show the rest.
 */
function inked(n) {
  if (n.clickable || n.y2 - n.y1 > 30 * watch.density) return n
  const half = Math.min(n.x2 - n.x1, n.own.length * 9 * watch.density) / 2
  return { ...n, x1: centre(n).x - half, x2: centre(n).x + half }
}

/** Scroll through a list: each item must come fully into view, with buttons big enough. */
async function listFits(name) {
  const items = new Map()
  let last = ''
  for (let tries = 0; tries < 20; tries++) {
    const now = places(await watch.sees(name, (all) => all.length > 0))
    if (now === last) break
    last = now
    await watch.drag(70)
  }
  last = ''
  for (let tries = 0; tries < 60; tries++) {
    const nodes = await watch.sees(name, (all) => all.length > 0)
    for (const n of nodes.filter((n) => n.own || n.clickable)) {
      const inButton = !n.clickable && nodes.some((b) => b.clickable && b !== n && b.x1 <= n.x1 && b.x2 >= n.x2 && b.y1 <= n.y1 && b.y2 >= n.y2)
      if (!n.label || inButton) continue
      const size = [n.x2 - n.x1, n.y2 - n.y1].map((v) => v / watch.density)
      const was = items.get(n.label) ?? { button: n.clickable, wide: 0, high: 0, seen: false }
      // Buttons have round ends, and centred text doesn't fill its box's corners.
      const corner = (Math.min(...size, n.clickable ? MIN_TOUCH_DP : 34) * watch.density) / 2
      items.set(n.label, {
        ...was,
        wide: Math.max(was.wide, size[0]),
        high: Math.max(was.high, size[1]),
        seen: was.seen || insideCircle(inked(n), corner),
      })
    }
    const now = places(nodes)
    if (now === last) break
    last = now
    await watch.drag(-45)
  }
  for (const [label, { button, wide, high, seen }] of items) {
    console.log(`${name}: ${button ? 'button' : 'text'} "${label}" ${wide.toFixed(0)} x ${high.toFixed(0)} dp`)
    check(seen, `${name}: "${label}" never fits inside the round screen`)
    if (button) check(Math.min(wide, high) >= MIN_TOUCH_DP - 0.5, `${name}: button "${label}" is ${wide.toFixed(0)} x ${high.toFixed(0)} dp`)
  }
  check([...items.values()].some((i) => i.seen), `${name}: nothing was found on it`)
}

async function screens() {
  await watch.powerOn()
  await watch.install(apk)
  await watch.openApp('the waiting screen', (nodes) => nodes.some((n) => n.own === 'No round yet'))
  watch.picture('1-waiting')
  await listFits('Waiting')

  // The back nine: two-digit holes make the longest heading.
  await watch.phoneSays(fromPhone('back9'), () => isHole(10)(watch.look()))
  watch.picture('2-hole-par-4')
  gridFits('Hole 10', await onHole(10))
  nothingAtTheRim('Hole 10')

  const ten = { score: 6, putts: 3, fairway: 0 }
  const { cell } = await findCell(10, ten.score, ten.putts)
  watch.adb('shell', 'input', ...touchFor(cell, ten.fairway))
  const saved = await watch.seesText(savedText(10, ten))
  watch.picture('3-saved')
  nothingAtTheRim('Saved')
  const undo = saved.find((n) => n.clickable && n.label === 'Undo')
  check(undo && Math.min(undo.x2 - undo.x1, undo.y2 - undo.y1) >= (MIN_TOUCH_DP - 0.5) * watch.density, 'Saved: Undo is too small')
  await sleep(500)
  watch.tap(undo)
  await onHole(10)
  const blank = watch.stored(ROUND)
  assert.deepEqual(blank.holes.map((h) => [h.score, h.putts, h.fairway]), Array(9).fill([null, null, null]))
  console.log('Undo cleared the hole on disk')

  // Left alone, "Saved" moves on by itself.
  watch.linger(false)
  const again = await findCell(10, 5, 2)
  watch.tap(again.cell)
  await onHole(11)
  watch.linger(true)
  watch.picture('4-hole-par-5')
  gridFits('Hole 11', await onHole(11))
  nothingAtTheRim('Hole 11')
  await enter(11, { score: 7, putts: 2, fairway: 1 })
  await onHole(12)
  watch.picture('5-hole-par-3')
  gridFits('Hole 12', await onHole(12))
  nothingAtTheRim('Hole 12')

  await openMore(12)
  watch.picture('6-more')
  await listFits('More')
  await watch.tapItem('Other score')
  await watch.seesText('Putts')
  watch.picture('7-other-score')
  await listFits('Other score')
  await watch.tapItem('Back')
  await onHole(12)

  // The phone has a different score for hole 10, entered without having seen ours.
  const op = { id: '00000000000000aa', round: ROUND, hole: 10, field: 'score', value: 4, t: 1, device: 'p-00c0ffee', over: [] }
  await watch.phoneSays(fromPhone('back9', [op]), () => watch.stored(ROUND).conflicts.length === 1)
  await openMore(12)
  await watch.tapItem('All holes')
  await watch.seesText('12 Par 3')
  watch.picture('8-all-holes')
  await listFits('All holes')
  await watch.tapItem('10 Par 4')
  await watch.seesText('which is right?')
  watch.picture('9-two-scores')
  await listFits('Two scores')
  await watch.tapItem('Phone 4')
  await watch.seesText('10 Par 4')
  const settled = watch.stored(ROUND)
  assert.deepEqual(settled.conflicts, [])
  assert.deepEqual(settled.holes.slice(0, 3).map((h) => [h.score, h.putts, h.fairway]), [[4, 2, null], [7, 2, 1], [null, null, null]])
  console.log('Choosing the phone’s score settled it on disk')

  await watch.tapItem('Finish round')
  await watch.seesText('No score on holes')
  watch.picture('10-finish-early')
  await listFits('Finish early')
  await watch.tapItem('Finish anyway')
  await watch.seesText('Round finished')
  watch.picture('11-finished')
  await listFits('Finished')
  assert.equal(watch.stored(ROUND).done, true)

  assert(problems.length === 0, `${problems.length} things don't fit or are too small:\n${problems.join('\n')}`)
  console.log('Every screen fits the round display')
}

try {
  const run = { 'power-cut': powerCut, screens }[test]
  assert(run, `No test called ${test}`)
  await run()
} catch (err) {
  console.log(`::error::Watch ${test}: ${err.message.split('\n')[0]}${err.cause ? ` (${err.cause.message.split('\n')[0]})` : ''}`)
  watch.explain()
  throw err
} finally {
  watch.off()
}
