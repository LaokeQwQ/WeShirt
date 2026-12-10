import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const project = fileURLToPath(new URL('../../', import.meta.url))
const name = process.argv[2] || 'weshirt-mobile-store'
if (!['weshirt-mobile-store', 'weshirt-site-store'].includes(name)) throw new Error('Unknown CloudBase storage function')
const output = resolve(project, '.cloudbase-build', name)
await mkdir(output, { recursive: true })
await build({ entryPoints: [resolve(project, 'tools/cloudbase-fn', name, 'index.mjs')], outfile: resolve(output, 'index.js'), bundle: true, platform: 'node', target: 'node22', format: 'cjs', external: ['@cloudbase/node-sdk'], legalComments: 'eof' })
await writeFile(resolve(output, 'package.json'), JSON.stringify({ name, version: '1.0.0', private: true, main: 'index.js', engines: { node: '>=22' }, dependencies: { '@cloudbase/node-sdk': '3.18.7' }, overrides: { '@cloudbase/database': '^1.5.1', axios: '^1.22.0' } }, null, 2) + '\n')
console.log(`CloudBase bundle: .cloudbase-build/${name} (index.main)`)
