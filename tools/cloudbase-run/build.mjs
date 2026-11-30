import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { isAbsolute, relative, resolve } from 'node:path'
import { build } from 'esbuild'

const project = fileURLToPath(new URL('../../', import.meta.url))
const frontend = resolve(project, 'dist')
const source = resolve(project, 'tools/cloudbase-run')
const output = resolve(project, '.cloudbase-build/weshirt-run')
const apkName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.apk$/
const maximumApk = 250 * 1024 * 1024

async function fileDigest(file) {
  const hash = createHash('sha256')
  for await (const data of createReadStream(file)) hash.update(data)
  return hash.digest('hex')
}

async function copyRelease(from, to) {
  const entries = await readdir(from, { withFileTypes: true })
  const files = new Set(entries.filter(entry => entry.isFile() && (entry.name === 'latest.json' || apkName.test(entry.name))).map(entry => entry.name))
  const manifestPath = resolve(from, 'latest.json')
  if (!files.has('latest.json') || (await stat(manifestPath)).size > 16384) throw new Error('OTA manifest is missing or too large')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const apk = typeof manifest.apk === 'string' ? manifest.apk.match(/^\/updates\/android\/(.+)$/)?.[1] : ''
  if (!apkName.test(apk || '') || !files.has(apk) || !Number.isInteger(manifest.versionCode) || manifest.versionCode < 1 ||
    manifest.versionCode > 2_100_000_000 || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(manifest.versionName || '') ||
    !Number.isInteger(manifest.size) || manifest.size < 1 || manifest.size > maximumApk ||
    !/^[a-fA-F0-9]{64}$/.test(manifest.sha256 || '')) throw new Error('OTA manifest is invalid')
  const currentApk = resolve(from, apk)
  if ((await stat(currentApk)).size !== manifest.size || await fileDigest(currentApk) !== manifest.sha256.toLowerCase()) {
    throw new Error('OTA APK does not match its manifest')
  }
  await mkdir(to, { recursive: true })
  for (const file of files) await cp(resolve(from, file), resolve(to, file))
}

const releaseDir = process.env.WESHIRT_OTA_DIR ? resolve(process.env.WESHIRT_OTA_DIR) : null
if (releaseDir) {
  const location = relative(output, releaseDir)
  if (!location || (!isAbsolute(location) && location.split(/[\\/]/)[0] !== '..')) {
    throw new Error('OTA source must be outside the build output')
  }
}
await rm(output, { recursive: true, force: true })
await mkdir(output, { recursive: true })
await build({
  entryPoints: [resolve(source, 'index.mjs')],
  outfile: resolve(output, 'index.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['@cloudbase/node-sdk'],
  legalComments: 'eof',
})
for (const name of ['package.json', 'package-lock.json', 'Dockerfile']) await cp(resolve(source, name), resolve(output, name))
await cp(frontend, resolve(output, 'dist'), { recursive: true, filter: file => relative(frontend, file).split(/[\\/]/)[0] !== 'updates' })
if (releaseDir) await copyRelease(releaseDir, resolve(output, 'dist/updates/android'))
console.log('CloudBase Run build context: .cloudbase-build/weshirt-run')
