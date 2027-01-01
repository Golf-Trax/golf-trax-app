// Renders the app icons and launch logo from public/icon.svg.
// Run from the repository root after changing that file: node ios/scripts/render-icons.mjs
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const SVG = readFileSync('public/icon.svg', 'utf8')
const BACKGROUND = /<rect width="512" height="512" rx="112" fill="#166534"\/>/
if (!BACKGROUND.test(SVG)) throw new Error('public/icon.svg changed shape; update this script')

// Apple rounds the corners itself and refuses icons with transparency.
const square = SVG.replace(BACKGROUND, '<rect width="512" height="512" fill="#166534"/>')
const logo = SVG.replace(BACKGROUND, '')

const preinstalled = '/opt/pw-browsers/chromium'
const browser = await chromium.launch(existsSync(preinstalled) ? { executablePath: preinstalled } : {})

async function render(svg, size, path, transparent) {
  const page = await browser.newPage({ viewport: { width: size, height: size } })
  const sized = svg.replace('width="512" height="512">', `width="${size}" height="${size}" style="display:block">`)
  await page.setContent(`<body style="margin:0;background:${transparent ? 'transparent' : '#166534'}">${sized}</body>`)
  writeFileSync(path, await page.screenshot({ omitBackground: transparent }))
  await page.close()
}

await render(square, 1024, 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon.png', false)
await render(square, 1024, 'ios/App/Watch/Assets.xcassets/AppIcon.appiconset/AppIcon.png', false)
await render(logo, 160, 'ios/App/App/Assets.xcassets/LaunchLogo.imageset/LaunchLogo.png', true)
await render(logo, 320, 'ios/App/App/Assets.xcassets/LaunchLogo.imageset/LaunchLogo@2x.png', true)
await render(logo, 480, 'ios/App/App/Assets.xcassets/LaunchLogo.imageset/LaunchLogo@3x.png', true)
await browser.close()
