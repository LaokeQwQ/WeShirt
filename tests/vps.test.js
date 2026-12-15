import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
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
  const path = new URL('../tools/vps/postgres/bootstrap.sql', import.meta.url)
  const bootstrap = await readFile(path, 'utf8')
  const { rows } = await database.query('SELECT current_database() AS name')
  const roleSql = bootstrap.split('\n').filter(line => !line.startsWith('\\')).join('\n')
    .replaceAll(':"DBNAME"', '"' + rows[0].name + '"').replace(":'database_password'", "'fixture'")
  await database.exec(roleSql)
  for (const match of bootstrap.matchAll(/^\\ir (.+\.sql)$/gm)) {
    await database.exec(await readFile(new URL(match[1], path), 'utf8'))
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

test('pgpass uses the first matching entry even when a wildcard follows in the same chunk', async () => {
  const { getPassword } = createRequire(import.meta.resolve('pg'))('pgpass/lib/helper.js')
  const input = Readable.from([Buffer.from('db.example:5432:laundry:app:first\r\n*:*:*:*:fallback\r\n')])
  const connection = { host: 'db.example', port: 5432, database: 'laundry', user: 'app' }
  assert.equal(await new Promise(resolve => getPassword(connection, input, resolve)), 'first')
})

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

test('scheduler watchdog breaks hung sync, destroys locked client, self-heals next tick, and alerts on stuck locks', { timeout: 10000 }, async () => {
  const warnings = []
  const releasedErrors = []
  let runs = 0
  const recovered = Promise.withResolvers()
  const mockDatabase = {
    async connect() {
      const client = new EventEmitter()
      client.query = async () => ({ rows: [{ acquired: true }] })
      client.release = err => { releasedErrors.push(err ?? null) }
      return client
    },
  }
  const stop = startVpsScheduler({
    database: mockDatabase, intervalMs: 25, timeoutMs: 40, onError: code => warnings.push(code),
    async sync() {
      runs += 1
      if (runs === 1) return new Promise(() => {}) // hangs forever
      recovered.resolve()
    },
  })
  await recovered.promise
  await stop()
  assert.ok(warnings.includes('scheduled_sync_timeout'))
  assert.ok(releasedErrors[0] instanceof Error, 'hung tick must destroy lock-holding client')
  assert.equal(releasedErrors[1], null, 'subsequent tick releases cleanly after recovery')
  assert.equal(stop.getStats().timeouts, 1)
  assert.equal(stop.getStats().consecutiveFailures, 0)

  // Repeated contention alerts at threshold and resets once lock is acquired.
  const lockAlerts = []
  let attempts = 0
  const acquiredOnce = Promise.withResolvers()
  const contendedDb = {
    async connect() {
      const client = new EventEmitter()
      const idx = attempts++
      client.query = async sql => ({ rows: [{ acquired: idx >= 3 && sql.includes('pg_try_') }] })
      client.release = () => {}
      return client
    },
  }
  const stopContended = startVpsScheduler({
    database: contendedDb, intervalMs: 15, timeoutMs: 200, skipAlertThreshold: 3,
    onError: code => lockAlerts.push(code),
    async sync() { acquiredOnce.resolve() },
  })
  await acquiredOnce.promise
  await stopContended()
  assert.ok(lockAlerts.includes('scheduled_sync_lock_stuck'))
  assert.equal(stopContended.getStats().totalSkips, 3)
  assert.equal(stopContended.getStats().consecutiveSkips, 0)

  // Lock query failure destroys client rather than returning a potentially locked session.
  const lockFailReleases = []
  const lockFailDone = Promise.withResolvers()
  const failingDb = {
    async connect() {
      const client = new EventEmitter()
      client.query = async () => { throw new Error('lock_query_timeout') }
      client.release = err => { lockFailReleases.push(err); lockFailDone.resolve() }
      return client
    },
  }
  const stopFail = startVpsScheduler({ database: failingDb, intervalMs: 60000, onError: () => {}, async sync() {} })
  await lockFailDone.promise
  await stopFail()
  assert.ok(lockFailReleases[0] instanceof Error)
})

test('VPS exposes non-sensitive /api/health sync diagnostics, supports >8 WS sessions, and avoids PG lease writes', { timeout: 10000 }, async t => {
  const staticRoot = await mkdtemp(join(tmpdir(), 'weshirt-vps-ws-'))
  await writeFile(join(staticRoot, 'index.html'), '<title>VPS WS fixture</title>')
  await storage.store.put('user:vps-ws', { id: 'vps-ws', nick: 'WSUser' })
  assert.throws(() => loadVpsRuntime({ AUTH_SECRET: authSecret, WESHIRT_PUBLIC_ORIGIN: origin, WESHIRT_WS_MAX_SESSIONS: '0' }), /ws_max_sessions_invalid/)
  const runtime = loadVpsRuntime({
    AUTH_SECRET: authSecret, HAIER_MODE: 'mock', WESHIRT_PUBLIC_ORIGIN: origin,
    WESHIRT_SYNC_INTERVAL_SECONDS: '0', WESHIRT_WS_MAX_SESSIONS: '16', BUILDING_ID: 'fixturews',
  })
  assert.equal(runtime.wsMaxSessions, 16)
  const leaseWrites = []
  const wrappedStore = {
    ...storage.store,
    put: async (key, value) => {
      if (String(key).startsWith('community:ws-lease:')) leaseWrites.push(key)
      return storage.store.put(key, value)
    },
  }
  const service = startVpsService({
    runtime, storage: { ...storage, store: wrappedStore }, staticRoot,
    database: { async end() {} }, hostname: '127.0.0.1', port: 0,
  })
  t.after(async () => { await service.close(); await rm(staticRoot, { recursive: true, force: true }) })
  await once(service.server, 'listening')
  const port = service.server.address().port

  const healthRes = await http(port, '/api/health')
  assert.equal(healthRes.status, 200)
  const health = JSON.parse(healthRes.body)
  assert.equal(health.ok, true)
  assert.equal(health.mode, 'mock')
  assert.equal(typeof health.sync, 'object')
  assert.equal(typeof health.sync.stale, 'boolean')
  assert.equal(typeof health.sync.syncFailed, 'boolean')
  assert.ok(!healthRes.body.includes(authSecret))

  // Verify >8 concurrent WebSocket upgrades are accepted (default VPS cap is 256, here 16).
  const sockets = []
  try {
    for (let i = 0; i < 10; i++) {
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/channel', 'weshirt.channel.v1', { origin, headers: { Host: host } })
      await once(ws, 'open')
      sockets.push(ws)
    }
    const token = await issueToken('vps-ws', authSecret)
    const cfg = JSON.parse((await http(port, '/api/messages/realtime?channel=public', { authorization: 'Bearer ' + token })).body)
    assert.equal(cfg.enabled, true)
    assert.equal(cfg.expiresIn, 120000)
    assert.ok(Number.isFinite(Date.parse(cfg.serverNow)))
    const ready = once(sockets[0], 'message')
    sockets[0].send(JSON.stringify({ type: 'authenticate', ticket: cfg.ticket }))
    const [frame] = await ready
    assert.equal(JSON.parse(frame).type, 'ready')
    assert.deepEqual(leaseWrites, [], 'in-process VPS relay must not write WS leases to PostgreSQL')
  } finally {
    for (const ws of sockets) ws.terminate()
  }
})
