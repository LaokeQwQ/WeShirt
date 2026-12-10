import { build } from 'esbuild'
import { cp, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const project = fileURLToPath(new URL('../../', import.meta.url))
const name = process.argv[2] || 'weshirt-mobile-store'
if (!['weshirt-mobile-store', 'weshirt-site-store'].includes(name)) throw new Error('Unknown CloudBase storage function')
const source = resolve(project, 'tools/cloudbase-fn', name)
const output = resolve(project, '.cloudbase-build', name)
await mkdir(output, { recursive: true })
await build({ entryPoints: [resolve(source, 'index.mjs')], outfile: resolve(output, 'index.js'), bundle: true, platform: 'node', target: 'node22', format: 'cjs', external: ['@cloudbase/node-sdk'], legalComments: 'eof' })
for (const file of ['package.json', 'package-lock.json']) await cp(resolve(source, file), resolve(output, file))
console.log(`CloudBase bundle: .cloudbase-build/${name} (index.main)`)
