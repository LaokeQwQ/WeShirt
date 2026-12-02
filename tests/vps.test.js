import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { before, after } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import WebSocket from 'ws'
import { issueToken } from '../packages/core/auth.js'
import { createVpsDatabase, createVpsDatabaseStores, verifyVpsDatabase } from '../tools/vps/database.mjs'
import { loadVpsRuntime, startVpsService } from '../tools/vps/index.mjs'
import { startVpsScheduler } from '../tools/vps/scheduler.mjs'

const origin = 'https://laundry.example.org'
const host = new URL(origin).host
const authSecret = 'example-for-vps-automated-tests'
let database
let storage

before(async () => {
  database = new PGlite()
  await database.waitReady
  const path = new URL('../tools/vps/postgres/10-bootstrap.sh', import.meta.url)
  const bootstrap = (await readFile(path, 'utf8')).split("<<'SQL'\n")[1].split('\nSQL')[0]
  const { rows } = await database.query('SELECT current_database() AS name')
  const roleSql = bootstrap.split('\n').filter(line => !line.startsWith('\\')).join('\n')
    .replaceAll(':"database"', '"' + rows[0].name + '"').replace(":'database_password'", "'fixture'")
  await database.exec(roleSql)
  for (const match of bootstrap.matchAll(/^\\i \/weshirt-migrations\/(.+\.sql)$/gm)) {
    await database.exec(await readFile(new URL('../cloudbase/migrations/' + match[1], import.meta.url), 'utf8'))
  }
  storage = createVpsDatabaseStores(database)
  await assert.rejects(verifyVpsDatabase(database, storage), /database_role_invalid/)
  await database.exec('SET SESSION AUTHORIZATION weshirt_app')
  // SET SESSION AUTHORIZATION does not load connection defaults. A socket
  // authenticated as weshirt_app receives this setting from ALTER ROLE above.
  await database.query("SELECT set_config('request.jwt.claims', $1, false)", ['{"role":"service_role"}'])
  await verifyVpsDatabase(database, storage)
})
after(async () => { await database?.close() })

test('VPS adapter reuses the PostgreSQL protocol for batches, chunks and CAS', async () => {
  const { store, atomicStore } = storage
  const key = "fixture:key:';select 1--"
  const large = { value: '洗衣🧺'.repeat(18500) }
  await store.put('fixture:large', large)
  await store.put(key, null)
  await store.put('fixture:array', [0, '洗衣'])
  assert.deepEqual(await store.getMany([['fixture:large'], [key, 'fallback'], ['fixture:array'], ['missing', false]]),
    [large, null, [0, '洗衣'], false])
  await store.del(key)
  assert.equal(await store.get(key, 'gone'), 'gone')

  const atomicKey = 'mobile:session:fixture-vps'
  const expiresAt = Date.now() + 60000
  const creates = await Promise.all([1, 2, 3].map(value => atomicStore.compareAndSet(atomicKey, null, { value }, { expiresAt })))
  assert.equal(creates.filter(Boolean).length, 1)
  const current = await atomicStore.get(atomicKey)
  assert.equal(await atomicStore.compareAndSet(atomicKey, current.version, { value: 4 }, { expiresAt }), true)
  assert.equal(await atomicStore.compareAndSet(atomicKey, current.version, { value: 5 }, { expiresAt }), false)
  assert.equal((await atomicStore.get(atomicKey)).value.value, 4)
  assert.throws(() => createVpsDatabase('postgres://postgres:fixture@localhost/db'), /database_url_invalid/)
})

test('scheduler takes one database lock, skips competitors and waits for work when stopped', async () => {
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  const contender = Promise.withResolvers()
  const warnings = []
  let counter = 0
  const mockDatabase = { async connect() {
    const client = new EventEmitter()
    const index = counter++
    client.query = async sql => ({ rows: [{ acquired: index === 0 && sql.includes('pg_try_') }] })
    client.release = () => { if (index === 1) contender.resolve() }
    return client
  } }
  const stop = startVpsScheduler({ database: mockDatabase, intervalMs: 60000, onError: code => warnings.push(code),
    async sync() { started.resolve(); await pending.promise },
  })
  await started.promise
  const otherStop = startVpsScheduler({ database: mockDatabase, intervalMs: 60000, onError: code => warnings.push(code),
    async sync() { warnings.push('duplicate_sync') },
  })
  await contender.promise
  await otherStop()
  let stopped = false
  const submitted = stop().then(() => { stopped = true })
  await Promise.resolve()
  assert.equal(stopped, false)
  pending.resolve()
  await submitted
  assert.equal(counter, 2)
  assert.deepEqual(warnings, [])
})

function http(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const outbound = request({ hostname: '127.0.0.1', port, path, headers: { host, ...headers } }, incoming => {
      const chunks = []
      incoming.on('data', chunk => chunks.push(chunk))
      incoming.on('end', () => resolve({ status: incoming.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    outbound.on('error', reject)
    outbound.end()
  })
}

test('VPS serves web and an authenticated same-origin WebSocket while manual mode leaves the board alone', { timeout: 10000 }, async t => {
  const staticRoot = await mkdtemp(join(tmpdir(), 'weshirt-vps-'))
  await writeFile(join(staticRoot, 'index.html'), '<title>VPS fixture</title>')
  await mkdir(join(staticRoot, 'download'))
  await writeFile(join(staticRoot, 'download', 'index.html'), '<title>Download WeShirt</title>')
  await storage.store.put('user:vps-fixture', { id: 'vps-fixture', nick: 'Fixture' })
  const runtime = loadVpsRuntime({ AUTH_SECRET: authSecret, HAIER_MODE: 'mock', WESHIRT_PUBLIC_ORIGIN: origin,
    WESHIRT_SYNC_INTERVAL_SECONDS: '0', BUILDING_ID: 'fixture1', PUBLIC_BOARD_READ_URL: 'https://old.invalid/board',
    COMMUNITY_WS_GATEWAY_URL: 'wss://old.invalid/channel',
  })
  const service = startVpsService({ runtime, storage, staticRoot, database: { async end() {} }, hostname: '127.0.0.1', port: 0 })
  t.after(async () => { await service.close(); await rm(staticRoot, { recursive: true, force: true }) })
  await once(service.server, 'listening')
  const port = service.server.address().port
  assert.match((await http(port, '/')).body, /VPS fixture/)
  assert.match((await http(port, '/download/')).body, /Download WeShirt/)
  const site = await http(port, '/api/site')
  assert.equal(site.status, 200)
  assert.equal(JSON.parse(site.body).publicBoardReadUrl, undefined)
  assert.equal((await http(port, '/api/site', { host: 'unknown.example.org' })).status, 421)
  await http(port, '/api/machines')
  assert.equal(await storage.store.get('machines:fixture1'), null)

  const token = await issueToken('vps-fixture', authSecret)
  const config = await http(port, '/api/messages/realtime?channel=public', { authorization: 'Bearer ' + token })
  assert.equal(config.status, 200)
  const { enabled, url, ticket, protocol } = JSON.parse(config.body)
  assert.equal(enabled, true)
  assert.equal(url, 'wss://' + host + '/channel')
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/channel', protocol, { origin, headers: { Host: host } })
  try {
    await once(socket, 'open')
    const ready = once(socket, 'message')
    socket.send(JSON.stringify({ type: 'authenticate', ticket }))
    const [frame] = await ready
    assert.equal(JSON.parse(frame).type, 'ready')
    const disconnect = once(socket, 'close')
    await service.close()
    assert.equal((await disconnect)[0], 1001)
  } finally { socket.terminate() }
})
