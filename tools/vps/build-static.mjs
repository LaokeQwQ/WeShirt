import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'

const drafts = new URL('../../cloudbase/downloads/', import.meta.url)
const output = new URL('../../dist/download/', import.meta.url)
const iosUpdatesSrc = new URL('../../cloudbase/updates/ios/latest.json', import.meta.url)
const iosUpdatesDir = new URL('../../dist/updates/ios/', import.meta.url)
const html = await readFile(new URL('index.html', drafts), 'utf8')
const marker = 'src="./release.js"'
if (!html.includes(marker)) throw new Error('Download page release script missing')
await Promise.all([
  mkdir(output, { recursive: true }),
  mkdir(iosUpdatesDir, { recursive: true }),
])
await Promise.all([
  writeFile(
    new URL('index.html', output),
    html.replace(marker, marker + ' data-release-base="/updates/android/" data-ios-release-base="/updates/ios/"'),
  ),
  ...['style.css', 'icon.svg', 'release.js', 'demo.js', 'demo-cover.webp'].map(file => copyFile(new URL(file, drafts), new URL(file, output))),
  copyFile(iosUpdatesSrc, new URL('latest.json', iosUpdatesDir)),
])
