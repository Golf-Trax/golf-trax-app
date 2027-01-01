// Draws the Android icon and splash images from public/icon.svg, using Playwright's
// Chromium. The results are committed; rerun after changing the icon:
//   node android/render-icons.mjs
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { chromium } from '@playwright/test'

const here = import.meta.dirname
const res = path.join(here, 'app/src/main/res')
const svg = readFileSync(path.join(here, '../public/icon.svg'), 'utf8')

const background = /<rect width="512" height="512"[^>]*\/>/
if (!background.test(svg)) throw new Error('public/icon.svg no longer starts with its background')
const art = svg.replace(background, '')

// The artwork spans 158–392 × 120–434. Framed like this it stays inside the circle
// every launcher mask leaves visible (66 of the 108 dp; the splash is the same).
const framed = (source) => source.replace(/viewBox="[^"]*"/, 'viewBox="-66.5 -64.5 683 683"')
const white = (source) => source.replace(/fill="#[0-9a-f]{6}"/gi, 'fill="#ffffff"')

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 }
const images = Object.entries(DENSITIES).flatMap(([name, scale]) => [
  [framed(art), 108 * scale, `mipmap-${name}/ic_launcher_foreground.png`],
  [white(framed(art)), 108 * scale, `mipmap-${name}/ic_launcher_monochrome.png`],
  [framed(art), 288 * scale, `drawable-${name}/splash_icon.png`],
])
// The square icon Google Play asks for. It rounds the corners itself.
images.push([svg.replace('rx="112"', ''), 512, '../ic_launcher-playstore.png'])

const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM_PATH || undefined })
const page = await browser.newPage()
for (const [source, size, file] of images) {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(
    `<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${source}`,
  )
  const target = path.join(res, file)
  mkdirSync(path.dirname(target), { recursive: true })
  await page.screenshot({ path: target, omitBackground: true })
}
await browser.close()
