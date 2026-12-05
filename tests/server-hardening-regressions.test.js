import test from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { createApp, runSync } from '../server/app.js'
import { registerRequestSafety } from '../server/request-safety.js'
import { createMemoryStore } from '../packages/core/store.js'
import { issueToken } from '../packages/core/auth.js'
import { createHaierClient } from '../packages/core/haier.js'
import { createWebPush, generateVapidKeys } from '../packages/core/webpush.js'

const SECRET = 'server-hardening-test-secret-at-least-32-chars'
const ADMIN = 'admin-hardening-secret-token'

function createMemoryMobileAtomicStore() {
  const records = new Map()
  return {
    consistency: 'linearizable',
    durable: true,
    records,
    async get(key) {
      const row = records.get(key)
      return row?.expiresAt > Date.now() ? structuredClone({ version: row.version, value: row.value }) : null
    },
    async compareAndSet(key, version, value, { expiresAt }) {
      const row = records.get(key)
      const current = row?.expiresAt > Date.now() ? row : null
      if ((current?.version ?? null) !== version) return false
      records.set(key, { version: crypto.randomUUID(), value: structuredClone(value), expiresAt })
      return true
    },
  }
}

function makeEnv(extra = {}) {
  return { AUTH_SECRET: SECRET, ADMIN_TOKEN: ADMIN, BUILDING_ID: 'b1', HAIER_MODE: 'mock', ...extra }
}

async function req(app, method, path, { body, headers = {} } = {}) {
  const h = { ...headers }
  if (body !== undefined) h['content-type'] = 'application/json'
  const res = await app.fetch(new Request('https://weshirt.example' + path, {
    method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined,
  }))
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json }
}

// ── P0: Sync resilience & self-healing ──

test('P0: runSync catches configuration failures and exposes in-memory syncFailed when meta:sync write fails', async () => {
  const store = createMemoryStore()
  const staleAt = new Date(Date.now() - 10 * 60_000).toISOString()
  await store.put('machines:b1', {
    board: { buildingId: 'b1', updatedAt: staleAt, floors: [{ code: '1F', machines: [{ id: 'm1', name: '1号机', state: 'idle', dormBuilding: 'guiyuan' }] }] },
  })
  await store.put('meta:sync', { lastFetchAt: staleAt, lastAttemptAt: Date.now() - 600_000, failCount: 0 })

  const origGet = store.get.bind(store)
  const origPut = store.put.bind(store)
  // Simulate PG outage during getSiteConfig + meta:sync persistence failure.
  let failConfig = true
  store.get = async (k, fb) => {
    if (failConfig && k === 'meta:site') throw new Error('pg_connection_refused')
    return origGet(k, fb)
  }
  store.put = async (k, v) => {
    if (k === 'meta:sync') throw new Error('pg_read_only')
    return origPut(k, v)
  }

  const result = await runSync(makeEnv(), store)
  assert.equal(result.errorStage, 'configuration')
  assert.ok(result.error)
  // Restoring site read, meta:sync in DB still has failCount: 0 because put failed,
  // yet /api/machines and /api/health must report syncFailed: true from in-memory fallback.
  failConfig = false
  const app = createApp({ store, env: makeEnv(), refreshOnRequest: false })
  const machinesRes = await req(app, 'GET', '/api/machines')
  assert.equal(machinesRes.status, 200)
  assert.equal(machinesRes.json.freshness.stale, true)
  assert.equal(machinesRes.json.freshness.syncFailed, true)
  assert.equal(machinesRes.json.freshness.errorStage, 'configuration')

  const healthRes = await req(app, 'GET', '/api/health')
  assert.equal(healthRes.status, 200)
  assert.equal(healthRes.json.ok, true)
  assert.equal(healthRes.json.sync.syncFailed, true)
  assert.equal(healthRes.json.sync.lastErrorStage, 'configuration')
})

test('P0: runSync watchdog releases syncJobs on hang so next sync succeeds, and probeAnonReadable aborts hung body', async () => {
  const store = createMemoryStore()
  const origGet = store.get.bind(store)
  let blockMapping = true
  store.get = async (k, fb) => {
    if (blockMapping && k === 'mapping:b1') return new Promise(() => {})
    return origGet(k, fb)
  }
  const timedOut = await runSync(makeEnv(), store, { raws: [{ id: 'm1', state: 1 }], timeoutMs: 40 })
  assert.equal(timedOut.error, 'sync_timeout')
  assert.equal(timedOut.errorStage, 'mapping')

  // Next runSync must NOT wait on the previous hung promise.
  blockMapping = false
  const recovered = await runSync(makeEnv(), store, { raws: [{ id: 'm1', state: 1 }], timeoutMs: 2000 })
  assert.equal(recovered.error, null)
  assert.equal(recovered.fetched, 1)

  // Late resolve/reject of a timed-out sync must NEVER overwrite a subsequent recovered snapshot or flip syncFailed back to true.
  const lateStore = createMemoryStore()
  const lateGet = lateStore.get.bind(lateStore)
  let deferredResolve = null
  let deferredReject = null
  let interceptMode = 'resolve'
  lateStore.get = async (k, fb) => {
    if (k === 'mapping:b1' && interceptMode === 'resolve') {
      interceptMode = 'off'
      return new Promise((resolve) => { deferredResolve = resolve })
    }
    if (k === 'mapping:b1' && interceptMode === 'reject') {
      interceptMode = 'off'
      return new Promise((_, reject) => { deferredReject = reject })
    }
    return lateGet(k, fb)
  }
  // Case A: Sync #1 (stale state=3 faulty) hangs in mapping -> times out -> Sync #2 (fresh state=1 idle) recovers -> Sync #1 resolves late.
  const hungResolve = await runSync(makeEnv(), lateStore, { raws: [{ id: 'm1', name: '1号机', state: 3 }], timeoutMs: 30 })
  assert.equal(hungResolve.error, 'sync_timeout')
  const freshAfterResolve = await runSync(makeEnv(), lateStore, { raws: [{ id: 'm1', name: '1号机', state: 1 }], timeoutMs: 2000 })
  assert.equal(freshAfterResolve.error, null)
  const freshSnapA = await lateStore.get('machines:b1', null)
  assert.equal(freshSnapA.board.floors[0].machines[0].upstreamState, 'idle')
  deferredResolve(null)
  await new Promise((r) => setTimeout(r, 30))
  const afterLateResolveSnap = await lateStore.get('machines:b1', null)
  assert.equal(afterLateResolveSnap.board.updatedAt, freshSnapA.board.updatedAt, 'late-resolving timed-out sync must not overwrite fresh snapshot')
  assert.equal(afterLateResolveSnap.board.floors[0].machines[0].upstreamState, 'idle')
  assert.equal((await lateStore.get('meta:sync', null)).failCount, 0)

  // Case B: Sync #1 hangs in mapping -> times out -> Sync #2 recovers -> Sync #1 rejects late.
  interceptMode = 'reject'
  const hungReject = await runSync(makeEnv(), lateStore, { raws: [{ id: 'm1', name: '1号机', state: 3 }], timeoutMs: 30 })
  assert.equal(hungReject.error, 'sync_timeout')
  const freshAfterReject = await runSync(makeEnv(), lateStore, { raws: [{ id: 'm1', name: '1号机', state: 1 }], timeoutMs: 2000 })
  assert.equal(freshAfterReject.error, null)
  deferredReject(new Error('late_db_timeout'))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal((await lateStore.get('meta:sync', null)).failCount, 0, 'late-rejecting timed-out sync must not overwrite recovered meta:sync')
  const checkApp = createApp({ store: lateStore, env: makeEnv(), refreshOnRequest: false })
  const checkMachines = await req(checkApp, 'GET', '/api/machines')
  assert.equal(checkMachines.json.freshness.syncFailed, false, 'late rejection must not flip /api/machines syncFailed back to true')
  const checkHealth = await req(checkApp, 'GET', '/api/health')
  assert.equal(checkHealth.json.sync.syncFailed, false, 'late rejection must not flip /api/health syncFailed back to true')

  // Case C: runSync watchdog aborts in-flight Haier fetch via propagated AbortSignal.
  const abortStore = createMemoryStore()
  const origHaierFetch = globalThis.fetch
  let haierAborted = false
  globalThis.fetch = async (_url, init) => new Promise((_, reject) => {
    const failAbort = () => { haierAborted = true; reject(new Error('aborted')) }
    if (init?.signal?.aborted) failAbort()
    else init?.signal?.addEventListener('abort', failAbort, { once: true })
  })
  try {
    const abortRes = await runSync(makeEnv({
      HAIER_MODE: 'real',
      HAIER_URL: 'https://haier.example.org/api',
      HAIER_POSITION_ID: '12345',
      HAIER_TIMEOUT_MS: '5000',
    }), abortStore, { timeoutMs: 40 })
    assert.equal(abortRes.error, 'sync_timeout')
    assert.equal(haierAborted, true, 'runSync watchdog must abort in-flight haier fetch via signal')
  } finally {
    globalThis.fetch = origHaierFetch
  }

  // probeAnonReadable must abort a stalled response body within HAIER_PROBE_TIMEOUT_MS.
  const origFetch = globalThis.fetch
  let bodyCancelled = false
  const expiredJwt = 'e30.' + Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url') + '.sig'
  globalThis.fetch = async (url) => {
    if (String(url).includes('floorCodeList')) {
      return {
        ok: true,
        status: 200,
        body: { cancel: async () => { bodyCancelled = true } },
        json: () => new Promise(() => {}),
      }
    }
    return new Response(JSON.stringify({ code: 0, data: [] }))
  }
  try {
    const t0 = Date.now()
    const envWithExpired = makeEnv({
      HAIER_URL: 'https://haier.example.org/api',
      HAIER_POSITION_ID: '12345',
      HAIER_HEADERS: JSON.stringify({ Authorization: 'Bearer ' + expiredJwt }),
      HAIER_PROBE_TIMEOUT_MS: '50',
    })
    const res = await runSync(envWithExpired, store, { raws: [{ id: 'm1', state: 1 }], selfCheckTimeoutMs: 2000 })
    assert.equal(res.error, null)
    assert.ok(Date.now() - t0 < 1000, 'stalled probeAnonReadable body must not hang sync')
    assert.equal(bodyCancelled, true, 'stalled probeAnonReadable body must be cancelled')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('P0: haier client enforces overall HAIER_TOTAL_TIMEOUT_MS budget and webpush cancels response bodies', async () => {
  const client = createHaierClient({
    HAIER_MODE: 'real',
    HAIER_URL: 'https://haier.example.org/api',
    HAIER_POSITION_ID: '100',
    HAIER_TIMEOUT_MS: '200',
    HAIER_TOTAL_TIMEOUT_MS: '60',
  }, {
    fetch: async (url, init) => {
      if (String(url).includes('floorCodeList')) return Response.json({ code: 0, data: ['1', '2', '3'] })
      if (String(url).includes('positionDevice')) return Response.json({ code: 0, data: [{ categoryCode: '00', total: 5 }] })
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    },
  })
  const t0 = Date.now()
  await assert.rejects(client.fetchStatus(), /HAIER timeout/)
  assert.ok(Date.now() - t0 < 500, 'total timeout budget must bound multi-combo fetches')

  const keys = await generateVapidKeys()
  const wp = createWebPush({ VAPID_PRIVATE_JWK: JSON.stringify(keys.privateJwk) })
  const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const uaJwk = await crypto.subtle.exportKey('jwk', ua.publicKey)
  const uaPoint = Buffer.concat([Buffer.from([4]), Buffer.from(uaJwk.x, 'base64url'), Buffer.from(uaJwk.y, 'base64url')])
  const origFetch = globalThis.fetch
  let cancelled = 0
  globalThis.fetch = async () => ({
    status: 201,
    body: { cancel: async () => { cancelled += 1 } },
  })
  try {
    const sub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-endpoint',
      keys: {
        p256dh: uaPoint.toString('base64url'),
        auth: Buffer.from('0123456789abcdef').toString('base64url'),
      },
    }
    const r = await wp.send(sub, { title: 'test' })
    assert.equal(r.ok, true)
    assert.equal(cancelled, 1, 'webpush must cancel response body to avoid socket leaks')
  } finally {
    globalThis.fetch = origFetch
  }
})

// ── P1: Security, RBAC, concurrency, locks & cross-end contracts ──

test('P1: MCP enforces assistant.view, board.view, and building scope permissions', async () => {
  const store = createMemoryStore()
  const atomicStore = createMemoryMobileAtomicStore()
  await store.put('user:u_mcp', { id: 'u_mcp', nick: '小李', dormBuilding: 'guiyuan' })
  await store.put('machines:b1', {
    board: {
      buildingId: 'b1',
      updatedAt: new Date().toISOString(),
      floors: [{ code: '1F', machines: [{ id: 'm1', name: '1号机', state: 'idle', dormBuilding: 'guiyuan' }] }],
    },
  })
  const app = createApp({ store, env: makeEnv(), mobile: { atomicStore }, refreshOnRequest: false })
  const userTok = await issueToken('u_mcp', SECRET)
  const issued = await req(app, 'POST', '/api/assistant/mcp-token', { headers: { authorization: 'Bearer ' + userTok } })
  assert.equal(issued.status, 200)
  const mcpToken = issued.json.token

  const callMcp = (method, params) => req(app, 'POST', '/api/mcp', {
    headers: { authorization: 'Bearer ' + mcpToken },
    body: { jsonrpc: '2.0', id: 1, method, params },
  })

  // Baseline allowed
  const ok = await callMcp('tools/call', { name: 'get_machine_status', arguments: { kind: 'all' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.result.isError, false)

  // Revoke board.view -> get_machine_status rejected as error
  await store.put('access:user:u_mcp', { permissions: { board: { view: false, operate: false } } })
  const noBoard = await callMcp('tools/call', { name: 'get_machine_status', arguments: { kind: 'all' } })
  assert.equal(noBoard.status, 200)
  assert.equal(noBoard.json.result.isError, true)
  assert.match(noBoard.json.result.content[0].text, /权限/)

  // Scope board.viewBuildings to liuyuan only -> guiyuan user rejected
  await store.put('access:user:u_mcp', { permissions: { board: { view: true, operate: false, viewBuildings: ['liuyuan'], operateBuildings: ['liuyuan'] } } })
  const outOfScope = await callMcp('tools/call', { name: 'get_machine_status', arguments: { kind: 'all' } })
  assert.equal(outOfScope.json.result.isError, true)
  assert.match(outOfScope.json.result.content[0].text, /范围/)

  // Revoke assistant.view -> entire /api/mcp rejected with 403
  await store.put('access:user:u_mcp', { permissions: { assistant: { view: false, operate: false } } })
  const denied = await callMcp('tools/list', {})
  assert.equal(denied.status, 403)
})

test('P1: temporary admin can delete messages without null user deref, and scoped board counts abnormal as occupied', async () => {
  const store = createMemoryStore()
  const atomicStore = createMemoryMobileAtomicStore()
  const app = createApp({ store, env: makeEnv(), mobile: { atomicStore }, refreshOnRequest: false })
  await store.put('user:u_author', { id: 'u_author', nick: '张三', dormBuilding: 'guiyuan' })
  await store.put('messages:b1', [{
    id: 'msg_temp_1', userId: 'u_author', nick: '张三', text: '测试留言',
    channel: 'guiyuan', dormBuilding: 'guiyuan', at: new Date().toISOString(),
  }])
  await store.put('machines:b1', {
    board: {
      buildingId: 'b1',
      updatedAt: new Date().toISOString(),
      floors: [{
        code: '1F',
        machines: [
          { id: 'm1', name: '1号机', state: 'abnormal', dormBuilding: 'guiyuan' },
          { id: 'm2', name: '2号机', state: 'idle', dormBuilding: 'liuyuan' },
        ],
      }],
    },
  })

  const created = await req(app, 'POST', '/api/admin/access-codes', {
    headers: { 'x-admin-token': ADMIN, 'Idempotency-Key': 'create-temp-admin-code-01' },
    body: {
      name: '桂园临时',
      ttlHours: 2,
      permissions: {
        board: { view: true, operate: false, viewBuildings: ['guiyuan'], operateBuildings: ['guiyuan'] },
        adminMessages: { view: true, operate: true, viewBuildings: ['guiyuan'], operateBuildings: ['guiyuan'] },
      },
    },
  })
  assert.equal(created.status, 200)
  const loggedIn = await req(app, 'POST', '/api/admin/login', { body: { token: created.json.code } })
  assert.equal(loggedIn.status, 200)
  const session = loggedIn.json.session

  // Delete via /api/messages/:id must NOT throw 500 on null user.id
  const del = await req(app, 'DELETE', '/api/messages/msg_temp_1', { headers: { 'x-admin-token': session } })
  assert.equal(del.status, 200)
  assert.deepEqual(await store.get('messages:b1', []), [])

  // Scoped board summary must count abnormal machine under occupied
  const boardRes = await req(app, 'GET', '/api/machines', { headers: { 'x-admin-token': session } })
  assert.equal(boardRes.status, 200)
  assert.equal(boardRes.json.board.total, 1)
  assert.equal(boardRes.json.board.occupied, 1)
})

test('P1: admin login enforces brute-force rate limiting, audit CSV neutralizes formulas, and clear-occupancy logs wasUser', async () => {
  const store = createMemoryStore()
  const app = createApp({ store, env: makeEnv(), refreshOnRequest: false })
  await store.put('occupancy:b1', { m1: { userId: 'u_holder', nick: '=HYPERLINK("http://evil")', endAt: new Date(Date.now() + 60_000).toISOString() } })

  // clear-occupancy must record wasUser BEFORE deleting occ[id]
  const cleared = await req(app, 'POST', '/api/admin/machine/m1/clear-occupancy', { headers: { 'x-admin-token': ADMIN } })
  assert.equal(cleared.status, 200)
  const logs = await req(app, 'GET', '/api/admin/audit-logs?type=admin', { headers: { 'x-admin-token': ADMIN } })
  const clearEvent = logs.json.events.find((e) => e.action === '清除占用登记')
  assert.equal(clearEvent?.detail?.wasUser, 'u_holder')

  // Audit CSV formula injection neutralization
  const { logEvent } = await import('../packages/core/auditlog.js')
  await logEvent(store, { type: 'admin', action: '=CMD|calc', actorNick: '+1+1', target: '@SUM(A1)', level: 'info' })
  const csv = await req(app, 'GET', '/api/admin/audit-logs.csv', { headers: { 'x-admin-token': ADMIN } })
  assert.equal(csv.status, 200)
  assert.ok(csv.text.includes('"\'=CMD|calc"'))
  assert.ok(csv.text.includes('"\'+1+1"'))
  assert.ok(csv.text.includes('"\'@SUM(A1)"'))

  // Admin login rate limiting after 10 failed attempts on same IP
  for (let i = 0; i < 10; i++) {
    const r = await req(app, 'POST', '/api/admin/login', {
      headers: { 'x-forwarded-for': '203.0.113.10' },
      body: { token: 'wrong-password-' + i },
    })
    assert.equal(r.status, 401)
  }
  const blocked = await req(app, 'POST', '/api/admin/login', {
    headers: { 'x-forwarded-for': '203.0.113.10' },
    body: { token: ADMIN },
  })
  assert.equal(blocked.status, 429)
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1)

  // A different IP can still log in cleanly
  const otherIp = await req(app, 'POST', '/api/admin/login', {
    headers: { 'x-forwarded-for': '203.0.113.11' },
    body: { token: ADMIN },
  })
  assert.equal(otherIp.status, 200)
})

test('P1: DELETE /api/admin/user/:id cleans all indices/locks and DELETE /api/admin/message/:id cleans media and bumps revision', async () => {
  const store = createMemoryStore()
  const app = createApp({ store, env: makeEnv(), refreshOnRequest: false })
  await store.put('user:u_del', {
    id: 'u_del', nick: '待删', dingUserId: 'd1', dingUnionId: 'un1', takeCode: '123456', dormBuilding: 'guiyuan',
  })
  await store.put('userByDing:d1', 'u_del')
  await store.put('userByUnionId:un1', 'u_del')
  await store.put('takeCode:123456', 'u_del')
  await store.put('userByDevice:dev_secret_1', 'u_del')
  await store.put('access:user:u_del', { permissions: { board: { view: false } } })
  await store.put('occupancy:b1', { m1: { userId: 'u_del', taskId: 't1' } })
  await store.put('queue:b1', [{ machineId: 'm1', userId: 'u_del' }])
  await store.put('tasks:u_del', [{ id: 't1', machineId: 'm1' }])
  await store.put('messages:b1', [
    { id: 'msg_del_1', userId: 'u_del', channel: 'guiyuan', text: 'hi' },
    { id: 'msg_media_1', userId: 'u_other', channel: 'public', text: 'pic', media: { id: 'media_1' } },
  ])
  await store.put('community:media:media_1', { id: 'media_1', ownerId: 'u_other', channel: 'public', parts: 1 })
  await store.put('community:media:media_1:0', 'abc')

  const delUser = await req(app, 'DELETE', '/api/admin/user/u_del', { headers: { 'x-admin-token': ADMIN } })
  assert.equal(delUser.status, 200)
  assert.equal(await store.get('user:u_del', null), null)
  assert.equal(await store.get('userByDing:d1', null), null)
  assert.equal(await store.get('userByUnionId:un1', null), null)
  assert.equal(await store.get('takeCode:123456', null), null)
  assert.equal(await store.get('userByDevice:dev_secret_1', null), null)
  assert.equal(await store.get('access:user:u_del', null), null)
  assert.deepEqual(await store.get('occupancy:b1', {}), {})
  assert.deepEqual(await store.get('queue:b1', []), [])
  assert.ok(await store.get('community:revision:guiyuan', null), 'deleting user messages bumps channel revision')

  const delMsg = await req(app, 'DELETE', '/api/admin/message/msg_media_1', { headers: { 'x-admin-token': ADMIN } })
  assert.equal(delMsg.status, 200)
  assert.equal(await store.get('community:media:media_1', null), null, 'admin message delete cleans attached media meta')
  assert.equal(await store.get('community:media:media_1:0', null), null, 'admin message delete cleans attached media chunk')
  assert.ok(await store.get('community:revision:public', null), 'admin message delete bumps channel revision')
})

test('P1: idempotency key rolls back pending state on thrown error instead of sticking in 409 for 120s', async () => {
  const store = createMemoryStore()
  await store.put('user:u_idem', { id: 'u_idem', nick: '幂等用户', dormBuilding: 'guiyuan' })
  const origPut = store.put.bind(store)
  let putCalls = 0
  store.put = async (k, v) => {
    // 1st put writes state: 'pending'; 2nd put (completion write) throws transiently;
    // 3rd put (finally rollback) succeeds and removes the pending entry.
    if (String(k).startsWith('request:idempotency:')) {
      putCalls += 1
      if (putCalls === 2) throw new Error('transient_completion_write_error')
    }
    return origPut(k, v)
  }
  const app = new Hono()
  registerRequestSafety(app, { store, authenticate: async () => 'u_idem' })
  let attempts = 0
  app.post('/api/test-idem', (c) => {
    attempts += 1
    return c.json({ ok: true, attempts })
  })
  const headers = { 'Idempotency-Key': 'idem-key-rollback-test-01' }
  const first = await req(app, 'POST', '/api/test-idem', { headers, body: { value: 1 } })
  assert.equal(first.status, 500)
  // Immediate retry with the same Idempotency-Key must NOT be stuck with 409 idempotency_in_progress
  const second = await req(app, 'POST', '/api/test-idem', { headers, body: { value: 1 } })
  assert.equal(second.status, 200)
  assert.equal(second.json.ok, true)
  assert.equal(second.json.attempts, 2)
})

test('P1/Contracts: DELETE /api/tasks/:id returns occupancyReleased, widget-snapshot uses resolveMachineTime, telemetry & live env support custom dorms', async () => {
  const store = createMemoryStore()
  const now = Date.now()
  const platformEnd = new Date(now + 12 * 60_000).toISOString()
  const staleUserEnd = new Date(now + 45 * 60_000).toISOString()
  await store.put('user:u_c', { id: 'u_c', nick: '小王', dormBuilding: 'guiyuan' })
  await store.put('machines:b1', {
    board: {
      buildingId: 'b1',
      updatedAt: new Date(now).toISOString(),
      floors: [{
        code: '1F',
        machines: [{ id: 'm1', name: '1号机', state: 'occupied', upstreamState: 'occupied', finishAt: platformEnd, dormBuilding: 'guiyuan' }],
      }],
    },
  })
  await store.put('tasks:u_c', [{ id: 't1', machineId: 'm1', startAt: new Date(now - 5 * 60_000).toISOString(), endAt: staleUserEnd }])
  await store.put('occupancy:b1', { m1: { userId: 'u_c', taskId: 't1', endAt: staleUserEnd } })

  const app = createApp({ store, env: makeEnv(), refreshOnRequest: false })
  const tok = await issueToken('u_c', SECRET)

  // widget-snapshot must resolve calibrated platform finishAt instead of raw task.endAt
  const snap = await req(app, 'GET', '/api/mobile/widget-snapshot', { headers: { authorization: 'Bearer ' + tok } })
  assert.equal(snap.status, 200)
  assert.equal(snap.json.tasks[0].finishAt, platformEnd)
  assert.equal(snap.json.tasks[0].timeSource, 'upstream')
  assert.equal(snap.json.tasks[0].status, 'waiting')

  // DELETE /api/tasks/:id returns occupancyReleased: true when releasing occupancy, false when deleting an already-unoccupied task
  const del1 = await req(app, 'DELETE', '/api/tasks/t1', { headers: { authorization: 'Bearer ' + tok } })
  assert.equal(del1.status, 200)
  assert.equal(del1.json.occupancyReleased, true)
  const del2 = await req(app, 'DELETE', '/api/tasks/nonexistent', { headers: { authorization: 'Bearer ' + tok } })
  assert.equal(del2.status, 200)
  assert.equal(del2.json.occupancyReleased, false)

  // Adding a dynamic dorm building via PATCH /api/admin/site works immediately in /api/admin/telemetry?dorm=<newCode>
  const sitePatch = await req(app, 'PATCH', '/api/admin/site', {
    headers: { 'x-admin-token': ADMIN },
    body: {
      buildings: [{ code: 'guiyuan', name: '桂园' }, { code: 'songyuan', name: '松园' }],
      credentials: { webhook: 'https://oapi.dingtalk.com/robot/send?access_token=fixture123' },
    },
  })
  assert.equal(sitePatch.status, 200)
  const telem = await req(app, 'GET', '/api/admin/telemetry?dorm=songyuan&days=1', { headers: { 'x-admin-token': ADMIN } })
  assert.equal(telem.status, 200)
  // Runtime credentials updated via PATCH /api/admin/site propagate immediately to debug/sub-routers
  const dingDebug = await req(app, 'GET', '/api/debug/dingtalk?credentialsOnly=1', { headers: { 'x-admin-token': ADMIN } })
  assert.equal(dingDebug.status, 200)
  assert.equal(dingDebug.json.present.webhook, true)
})
