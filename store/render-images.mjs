// Draws the two Google Play pictures from public/icon.svg.
// Run from the repository root after changing that file: node store/render-images.mjs
import { existsSync, readFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const SVG = readFileSync('public/icon.svg', 'utf8')
const ROUNDED = 'rx="112" '
if (!SVG.includes(ROUNDED)) throw new Error('public/icon.svg changed shape; update this script')
const icon = SVG.replace(ROUNDED, '') // Google rounds the corners itself.
const FONT = 'font-family:Inter,system-ui,sans-serif'

const preinstalled = '/opt/pw-browsers/chromium'
const browser = await chromium.launch(existsSync(preinstalled) ? { executablePath: preinstalled } : {})

async function draw(path, width, height, html) {
  const page = await browser.newPage({ viewport: { width, height } })
  await page.setContent(`<style>svg{display:block}</style><body style="margin:0;background:#166534">${html}</body>`)
  await page.screenshot({ path })
  await page.close()
}

const OUT = 'store/google/en-US/images'
await draw(`${OUT}/icon.png`, 512, 512, icon)
await draw(
  `${OUT}/feature-graphic.png`,
  1024,
  500,
  `<div style="display:flex;align-items:center;height:500px;padding-left:90px;gap:30px">
    ${icon.replace('width="512" height="512">', 'width="330" height="330">')}
    <div style="${FONT};color:#f8fafc">
      <div style="font-size:84px;font-weight:700">GolfTrax</div>
      <div style="font-size:34px;margin-top:10px">Golf scoring that works offline</div>
    </div>
  </div>`,
)
await browser.close()
