import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'

const drafts = new URL('../../cloudbase/downloads/', import.meta.url)
const output = new URL('../../dist/download/', import.meta.url)
const html = await readFile(new URL('index.html', drafts), 'utf8')
const marker = 'src="./release.js"'
if (!html.includes(marker)) throw new Error('Download page release script missing')
await mkdir(output, { recursive: true })
await Promise.all([
  writeFile(new URL('index.html', output), html.replace(marker, marker + ' data-release-base="/updates/android/"')),
  ...['style.css', 'icon.svg', 'release.js'].map(file => copyFile(new URL(file, drafts), new URL(file, output))),
])
