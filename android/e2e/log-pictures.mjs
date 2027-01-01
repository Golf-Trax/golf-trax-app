// Gets the pictures back out of a CI log that android/e2e/watch.mjs printed them into.
//
//   gh run view --job <id> --log > log.txt
//   node android/e2e/log-pictures.mjs log.txt <folder>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const [log, folder] = process.argv.slice(2)
mkdirSync(folder, { recursive: true })
const pictures = new Map()
for (const [, name, part] of readFileSync(log, 'utf-8').matchAll(/\bPNG ([\w-]+) ([\w+/=]+)/g)) {
  pictures.set(name, (pictures.get(name) ?? '') + part)
}
for (const [name, data] of pictures) {
  writeFileSync(path.join(folder, `${name}.png`), Buffer.from(data, 'base64'))
  console.log(path.join(folder, `${name}.png`))
}
