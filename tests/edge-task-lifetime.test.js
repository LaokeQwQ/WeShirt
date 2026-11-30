import test from 'node:test'
import assert from 'node:assert/strict'
import { createPagesHandler } from '../functions/api/[[default]].js'
import { issueToken } from '../packages/core/auth.js'

const storageEnv = {
  SITE_STORE_URL: 'https://storage.example/api/site-store',
  SITE_STORE_SECRET: 'site-store-test-secret-at-least-32-characters',
  HAIER_MODE: 'mock', BUILDING_ID: 'b1',
}

const cloudBoardEnv = {
  ...storageEnv,
  CLOUDBASE_BOARD_READ_URL: 'https://example-env.ap-test.app.tcloudbase.com/read-board',
  CLOUDBASE_BOARD_READ_SECRET: 'synthetic-board-secret-for-edge-fast-path',
}

const cloudBoardEvent = 'evt_0123456789abcdef01234567'

function cloudBoardResponse({ dorm = 'test', machineDorm = dorm, ageMs = 2_000, ageSeconds = Math.floor(ageMs / 1_000),
  serverAgeMs = 0, stale = false, syncFailed = false, eventId = cloudBoardEvent } = {}) {
  const now = Date.now() - serverAgeMs
  const updatedAt = new Date(now - ageMs).toISOString()
  return Response.json({
    board: { dormBuilding: dorm, updatedAt, total: 1, floors: [{ machines: [{ id: 'cloud-only', dormBuilding: machineDorm }] }] },
    mapping: {}, freshness: { serverNow: new Date(now).toISOString(), updatedAt, ageSeconds, stale, syncFailed },
  }, { headers: { 'X-Event-ID': eventId, 'Set-Cookie': 'unexpected=upstream' } })
}

function createBridge(rows, beforeGet = async () => {}, observe = () => {}, cloudFetch) {
  return createPagesHandler({ fetch: async (url, options) => {
    if (cloudFetch && new URL(url).hostname.endsWith('.tcloudbase.com')) return cloudFetch(url, options)
    assert.equal(String(url), storageEnv.SITE_STORE_URL)
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + storageEnv.SITE_STORE_SECRET)
    const { op, key, keys, value, prefix } = JSON.parse(options.body)
    observe({ op, keys: keys || (key ? [key] : []) })
    const read = async key => {
      await beforeGet(key)
      return rows.has(key) ? { found: true, value: rows.get(key) } : { found: false }
    }
    let result
    if (op === 'get') {
      result = await read(key)
    } else if (op === 'get_many') {
      result = await Promise.all(keys.map(read))
    } else if (op === 'put') {
      rows.set(key, value)
      result = true
    } else if (op === 'delete') {
      result = rows.delete(key)
    } else if (op === 'list_keys') {
      result = { rows: [...rows].filter(([name]) => name.startsWith(prefix)).map(([key, value]) => ({ key, value })), next: null }
    } else {
      assert.fail('Unexpected bridge operation')
    }
    return Response.json({ protocolVersion: 1, ok: true, result })
  } })
}

function cloudBoardFixture(cloudFetch) {
  const now = Date.now()
  const env = { ...cloudBoardEnv, AUTH_SECRET: 'board-fixture-user-secret-for-real-auth' }
  const rows = new Map([
    ['meta:site', { buildings: [{ code: 'test', name: 'Test' }, { code: 'other', name: 'Other' }] }],
    ['meta:sync', { lastAttemptAt: now }],
    ['machines:b1', { board: { updatedAt: new Date(now).toISOString(), floors: [{ code: '1F', machines: [
      { id: 'edge-only', name: 'Edge machine', state: 'idle', dormBuilding: 'test' },
      { id: 'other-machine', name: 'Other machine', state: 'idle', dormBuilding: 'other' },
    ] }] } }],
    ['user:viewer', { id: 'viewer', dormBuilding: 'test' }],
    ['access:user:viewer', { permissions: { board: { view: true, viewBuildings: ['test'], operate: false, operateBuildings: [] } } }],
  ])
  const onRequest = createBridge(rows, undefined, undefined, cloudFetch)
  return {
    env,
    request(path = '/api/machines?dorm=test', options, overrides) {
      return onRequest({ env: { ...env, ...overrides }, request: new Request('https://site.example' + path, options), waitUntil() {} })
    },
  }
}

test('public queue reads the site, machine data and queue in a single storage request', async () => {
  const calls = []
  const rows = new Map([
    ['meta:site', { buildings: [{ code: 'test', name: 'Test' }] }],
    ['machines:b1', { board: { floors: [{ machines: [{ id: 'm1', dormBuilding: 'test', state: 'idle' }] }] } }],
    ['queue:b1', [{ id: 'q1', machineId: 'm1', userId: 'u1', nick: '排队用户', at: new Date().toISOString(), durationMin: 30 }]],
  ])
  const handle = createBridge(rows, undefined, call => calls.push(call))
  const response = await handle({ env: storageEnv, request: new Request('https://site.example/api/queue?dorm=test'), waitUntil() {} })
  assert.equal(response.status, 200)
  const { queue } = await response.json()
  assert.equal(queue[0].nick, '排**')
  assert.equal(queue[0].mine, false)
  assert.deepEqual(calls, [{ op: 'get_many', keys: ['machines:b1', 'mapping:b1', 'operations:health:b1', 'meta:site', 'queue:b1'] }])
})

test('Pages accepts the fresh scoped CloudBase board and only forwards the configured credential', async () => {
  const calls = []
  const { request } = cloudBoardFixture(async (url, options) => {
    calls.push({ url, options })
    return cloudBoardResponse()
  })
  const response = await request(undefined, { headers: { Origin: 'https://frontend.example', 'X-Fixture-Header': 'ignore' } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('X-WeShirt-Board-Source'), 'cloudbase')
  assert.equal(response.headers.get('X-Event-ID'), cloudBoardEvent)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://frontend.example')
  assert.match(response.headers.get('Vary'), /Authorization/)
  assert.equal(response.headers.get('Set-Cookie'), null)
  assert.equal((await response.json()).board.floors[0].machines[0].id, 'cloud-only')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, cloudBoardEnv.CLOUDBASE_BOARD_READ_URL + '?route=machines&dorm=test')
  assert.equal(calls[0].options.redirect, 'error')
  assert.deepEqual(calls[0].options.headers, { Authorization: 'Bearer ' + cloudBoardEnv.CLOUDBASE_BOARD_READ_SECRET })
})

test('Pages keeps credentialed, unscoped, malformed and non-GET requests on the application', async () => {
  let reads = 0
  const { request, env } = cloudBoardFixture(async () => { reads++; return cloudBoardResponse() })
  const authorization = 'Bearer ' + await issueToken('viewer', env.AUTH_SECRET)
  const forbidden = await request('/api/machines?dorm=other', { headers: { authorization } })
  assert.equal(forbidden.status, 403)
  for (const [path, options] of [
    ['/api/machines'], ['/api/machines?dorm=test&dorm=other'], ['/api/machines?dorm=test&building=b1'],
    ['/api/machines?dorm=test&token=invalid'], ['/api/machines?dorm=TEST'], ['/api/occupancy?dorm=test'],
    ['/api/machines?dorm=test', { method: 'HEAD' }], ['/api/machines?dorm=test', { method: 'POST' }],
    ['/api/machines?dorm=test', { headers: { 'X-Admin-Token': 'invalid' } }],
    ['/api/machines?dorm=test', { headers: { Cookie: 'session=fixture' } }],
  ]) {
    assert.equal((await request(path, options)).headers.get('X-WeShirt-Board-Source'), null)
  }
  assert.equal(reads, 0)
})

test('Pages falls back for failed, malformed, mismatched or stale CloudBase reads', async () => {
  const failures = [
    () => { throw Error('CloudBase unreachable') },
    () => Response.json({ error: { code: 'board_unavailable' } }, { status: 503 }),
    () => Response.json({ board: { dormBuilding: 'test' } }, { headers: { 'X-Event-ID': cloudBoardEvent } }),
    () => cloudBoardResponse({ eventId: 'invalid-event' }),
    () => cloudBoardResponse({ dorm: 'other' }),
    () => cloudBoardResponse({ machineDorm: 'other' }),
    () => cloudBoardResponse({ ageMs: 76_000, ageSeconds: 1 }),
    () => cloudBoardResponse({ ageMs: 76_000 }),
    () => cloudBoardResponse({ serverAgeMs: 80_000 }),
    () => cloudBoardResponse({ stale: true }),
    () => cloudBoardResponse({ syncFailed: true }),
  ]
  const { request } = cloudBoardFixture(async () => failures.shift()())
  while (failures.length) {
    const response = await request()
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('X-WeShirt-Board-Source'), null)
    assert.match(response.headers.get('X-Event-ID'), /^evt_[a-f0-9]{24}$/)
    assert.equal((await response.json()).board.floors[0].machines[0].id, 'edge-only')
  }
})

test('Pages never contacts a misconfigured board gateway and caps stalled CloudBase reads', async () => {
  let transportSignal
  const { request } = cloudBoardFixture(async (_url, { signal }) => {
    transportSignal = signal
    return new Promise(() => {})
  })
  for (const url of ['', 'https://example-env.ap-test.app.tcloudbase.com.evil.example/read-board',
    'https://example-env.ap-test.app.tcloudbase.com/read-board?token=fixture',
    'https://user:pass@example-env.ap-test.app.tcloudbase.com/read-board',
    'http://example-env.ap-test.app.tcloudbase.com/read-board']) {
    const result = await request(undefined, undefined, { CLOUDBASE_BOARD_READ_URL: url })
    assert.equal(result.headers.get('X-WeShirt-Board-Source'), null)
  }
  assert.equal(transportSignal, undefined)
  const response = await request()
  assert.equal(transportSignal.aborted, true)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('X-WeShirt-Board-Source'), null)
})

test('occupancy reads the current site and board in one call and batches only owners in the requested building', async () => {
  const env = { ...storageEnv, AUTH_SECRET: 'occupancy-fixture-secret-at-least-32' }
  const now = Date.now()
  const endAt = new Date(now + 600_000).toISOString()
  const startAt = new Date(now - 60_000).toISOString()
  const machines = [['m1', 'guiyuan'], ['m2', 'guiyuan'], ['private', 'liuyuan']].map(([id, dormBuilding]) => ({ id, dormBuilding, state: 'occupied' }))
  const occupancy = Object.fromEntries(machines.map(({ id }, index) => [id, { userId: `owner${index}`, taskId: id, endAt, startAt, nick: '测试用户' }]))
  const rows = new Map([
    ['meta:site', { buildings: [{ code: 'guiyuan', name: '测试楼' }, { code: 'liuyuan', name: '其他楼' }] }],
    ['machines:b1', { board: { updatedAt: new Date(now).toISOString(), floors: [{ machines }] } }],
    ['occupancy:b1', occupancy],
    ['tasks:owner0', [{ id: 'm1', endAt, note: '公开备注' }]],
    ['tasks:owner1', [{ id: 'm2', endAt, useDisinfectant: true }]],
    ['user:viewer', { id: 'viewer', dormBuilding: 'guiyuan' }],
    ['access:user:viewer', { permissions: { board: { view: true, viewBuildings: ['guiyuan'], operate: false, operateBuildings: [] } } }],
  ])
  const operations = []
  const request = createBridge(rows, undefined, operation => operations.push(operation))
  const get = (dorm, headers) => request({ env, request: new Request(`https://site.example/api/occupancy?dorm=${dorm}`, { headers }) })
  const response = await get('guiyuan')
  assert.equal(response.status, 200)
  const { occupancy: visible } = await response.json()
  assert.deepEqual(Object.keys(visible), ['m1', 'm2'])
  assert.equal(visible.m1.care.note, '公开备注')
  assert.equal(visible.m2.care.useDisinfectant, true)
  assert.deepEqual(operations, [
    { op: 'get_many', keys: ['meta:site', 'occupancy:b1', 'machines:b1', 'mapping:b1'] },
    { op: 'get_many', keys: ['tasks:owner0', 'tasks:owner1'] },
  ])
  const authorization = 'Bearer ' + await issueToken('viewer', env.AUTH_SECRET)
  assert.equal((await get('liuyuan', { authorization })).status, 403)
})

test('anonymous directory fetches its public avatar with the initial channel data', async () => {
  const rows = new Map([['community:avatar:public', 'fixture-public-icon']])
  const operations = []
  const request = createBridge(rows, undefined, operation => operations.push(operation))
  const response = await request({ env: storageEnv, request: new Request('https://site.example/api/messages/channels') })
  assert.equal(response.status, 200)
  const { channels } = await response.json()
  assert.deepEqual(channels.map(channel => [channel.code, channel.avatarData]), [['public', 'fixture-public-icon']])
  assert.deepEqual(operations, [{ op: 'get_many', keys: ['meta:site', 'messages:b1', 'community:avatar:public'] }])
})

test('Pages returns the existing public board while retaining unfinished sync in waitUntil', async () => {
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let syncStarted
  const started = new Promise(resolve => { syncStarted = resolve })
  const rows = new Map([
    ['machines:b1', { board: { updatedAt: new Date().toISOString(), floors: [{ code: '1F', machines: [
      { id: 'old-machine', name: '一号机', state: 'idle', dormBuilding: 'guiyuan' },
      { id: 'outside-machine', name: '其他楼栋洗衣机', state: 'idle', dormBuilding: 'liuyuan' },
    ] }] } }],
    ['meta:sync', { lastAttemptAt: 0 }],
    ['occupancy:b1', { 'outside-machine': { userId: 'outside-owner' } }],
  ])
  let blockedSync = false
  const reads = []
  const onRequest = createBridge(rows, async key => {
    reads.push(key)
    if (key === 'meta:haierAccounts') { blockedSync = true; syncStarted(); await blocked }
  })
  const tasks = []
  const context = {
    env: { ...storageEnv, AUTH_SECRET: 'edge-task-fixture-secret-long-enough' },
    request: new Request('https://site.example/api/machines?dorm=guiyuan'),
    waitUntil(task) { assert.equal(this, context); tasks.push(task) },
  }
  let timer, startedTimer
  try {
    const response = await Promise.race([
      onRequest(context),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Public board waited for background synchronization')), 1500) }),
    ])
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const data = await response.json()
    assert.equal(data.board.floors[0].machines[0].id, 'old-machine')
    await Promise.race([started, new Promise((_, reject) => { startedTimer = setTimeout(() => reject(Error('Background sync never started')), 1500) })])
    assert.equal(blockedSync, true)
    assert.ok(tasks.length > 0, 'The real sync promise must belong to the platform lifetime')
    assert.equal(reads.filter(key => key === 'meta:sync').length, 1)
    assert.equal(reads.filter(key => key === 'machines:b1').length, 1)
    assert.equal(reads.includes('tasks:outside-owner'), false)
  } finally {
    clearTimeout(timer)
    clearTimeout(startedTimer)
    release()
    await Promise.allSettled(tasks)
  }
})

test('Pages can report a traced unavailable board while first synchronization is still pending', async () => {
  let release
  const blocked = new Promise(resolve => { release = resolve })
  const reads = []
  const onRequest = createBridge(new Map(), async key => {
    reads.push(key)
    if (key === 'meta:haierAccounts') await blocked
  })
  const tasks = []
  const context = {
    env: { ...storageEnv, SYNC_WAIT_MS: '10' },
    request: new Request('https://site.example/api/machines?dorm=guiyuan'),
    waitUntil(task) { tasks.push(task) },
  }
  try {
    const response = await onRequest(context)
    const { error } = await response.json()
    assert.equal(response.status, 503)
    assert.equal(error.code, 'board_unavailable')
    assert.match(error.eventId, /^evt_[a-f0-9]{24}$/)
    assert.equal(reads.filter(key => key === 'machines:b1').length, 2, 'first read may observe a newly committed snapshot')
    assert.ok(tasks.length > 0)
  } finally {
    release()
    await Promise.allSettled(tasks)
  }
})

test('transient CloudBase board read failure can reuse a same-dorm public catalogue with unverified states', async () => {
  const at = new Date().toISOString()
  let fail = false
  const rows = new Map([
    ['machines:b1', { board: { updatedAt: at, floors: [{ code: '1F', machines: [
      { id: 'm', name: '一号机', state: 'idle', dormBuilding: 'guiyuan', privateField: 'fixture-private' },
    ] }] } }],
    ['meta:sync', { lastAttemptAt: Date.now() }],
  ])
  const onRequest = createBridge(rows, async key => { if (fail && key === 'machines:b1') throw Error('bridge unavailable') })
  const read = (dorm, headers) => onRequest({
    env: storageEnv,
    request: new Request('https://site.example/api/machines?dorm=' + dorm, { headers }),
    waitUntil() {},
  })
  assert.equal((await read('guiyuan')).status, 200)
  fail = true
  const response = await read('guiyuan')
  const output = await response.json()
  assert.equal(response.status, 200)
  assert.equal(output.board.floors[0].machines[0].state, 'unknown')
  assert.equal(output.board.idle, 0)
  assert.equal(output.freshness.stale, true)
  assert.match(output.freshness.eventId, /^evt_/)
  assert.doesNotMatch(JSON.stringify(output), /fixture-private/)
  assert.equal((await read('liuyuan')).status, 503)
  assert.equal((await read('guiyuan', { authorization: 'Bearer test' })).status, 503)
  rows.set('meta:site', { buildings: [{ code: 'guiyuan', name: '测试楼', enabled: false }] })
  assert.equal((await read('guiyuan')).status, 400, 'a fresh site policy overrides any warm fallback')
})

test('Pages rejects missing CloudBase configuration without using a KV binding', async () => {
  let touched = false
  const unsupportedStore = {
    async get() { touched = true }, async put() { touched = true }, async delete() { touched = true },
  }
  const onRequest = createPagesHandler({ fetch: async () => { touched = true } })
  const response = await onRequest({ env: { LAUNDRY_KV: unsupportedStore }, request: new Request('https://site.example/api/health') })
  assert.equal(response.status, 503)
  const { error } = await response.json()
  assert.equal(error.code, 'site_store_unavailable')
  assert.equal(error.eventId, response.headers.get('x-event-id'))
  assert.equal(touched, false)
})

test('Pages no longer serves the completed migration export route', async () => {
  const onRequest = createBridge(new Map())
  const response = await onRequest({ env: storageEnv, request: new Request('https://site.example/api/_migration/edge-store-export', {
    method: 'POST', body: JSON.stringify({ op: 'list', cursor: null }),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer former-migration-secret' },
  }) })
  assert.equal(response.status, 404)
  const { error } = await response.json()
  assert.equal(error.eventId, response.headers.get('x-event-id'))
})

test('storage probe reads from CloudBase across independent Pages runtimes', async () => {
  const rows = new Map()
  const env = { ...storageEnv, ADMIN_TOKEN: 'admin-test-token-at-least-32-characters' }
  const request = () => ({ env, request: new Request('https://site.example/api/debug/storage', { headers: { 'X-Admin-Token': env.ADMIN_TOKEN } }) })
  const first = await createBridge(rows)(request())
  assert.equal(first.status, 200)
  assert.equal((await first.json()).persistent, false)
  const second = await createBridge(rows)(request())
  const diagnostic = await second.json()
  assert.equal(second.status, 200)
  assert.equal(diagnostic.store.kind, 'cloudbase-postgres')
  assert.equal(diagnostic.persistent, true)
  assert.equal(diagnostic.hits, 2)
})
test('the board test gate keeps normal requests on the existing path', async () => {
  let upstreamCalls = 0
  const { request } = cloudBoardFixture(async () => { upstreamCalls++; return cloudBoardResponse() })
  const guarded = { CLOUDBASE_BOARD_READ_TEST_TOKEN: 'test-gate-fixture' }
  const reply = await request(undefined, undefined, guarded)
  assert.equal(reply.status, 200)
  assert.equal(reply.headers.get('x-weshirt-board-source'), null)
  assert.equal(upstreamCalls, 0)
  const verified = await request(undefined, { headers: { 'X-WeShirt-Board-Test': 'test-gate-fixture' } }, guarded)
  assert.equal(verified.headers.get('x-weshirt-board-source'), 'cloudbase')
  assert.equal(upstreamCalls, 1)
})
