import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { issueToken, verifyTicket } from '../packages/core/auth.js'
import { serveCloudBaseRun } from '../tools/cloudbase-run/service.mjs'

const origin = 'https://laundry.example.invalid'
const authSecret = 'synthetic-run-test-signing-secret'
const stagingSecret = 'synthetic_run_test_staging_token'
const gatewayHost = 'fixture-gateway.example.invalid'
const apk = 'WeShirt-v9-build99.apk'
const fixtureSite = { name: 'Fixture site', schoolId: 'private-fixture-school' }

async function fixture(t, options = {}) {
  const staticRoot = await mkdtemp(join(tmpdir(), 'weshirt-run-'))
  await mkdir(join(staticRoot, 'assets'))
  await mkdir(join(staticRoot, 'updates', 'android'), { recursive: true })
  await Promise.all(Object.entries({
    'index.html': '<title>Fixture</title>',
    'sw.js': 'self.skipWaiting()',
    'manifest.json': '{"name":"Fixture"}',
    'assets/index-abcdef.js': 'console.log("fixture")',
    'updates/android/latest.json': '{}',
    ['updates/android/' + apk]: 'fixture update',
  }).map(([path, data]) => writeFile(join(staticRoot, path), data)))
  const rows = new Map([
    ['meta:site', fixtureSite],
    ['user:fixture', { id: 'fixture', nick: 'Tester', dormBuilding: 'guiyuan' }],
  ])
  const calls = []
  const row = key => rows.has(key) ? { found: true, value: rows.get(key) } : { found: false }
  const { env, beforeRpc, ...serviceOptions } = options
  const rdb = {
    async rpc(name, args) {
      calls.push([name, args])
      await beforeRpc?.(name, args)
      let result
      if (name === 'weshirt_site_store_get') result = row(args.p_key)
      else if (name === 'weshirt_site_store_get_many') result = args.p_keys.map(row)
      else if (name === 'weshirt_site_store_list_keys') result = { rows: [], next: null }
      else if (name === 'weshirt_site_store_put') { rows.set(args.p_key, args.p_value); result = true }
      else if (name === 'weshirt_mobile_atomic_get') result = null
      else throw new Error('unexpected fixture RPC ' + name)
      return { data: { protocolVersion: 1, ok: true, result } }
    },
  }
  const service = serveCloudBaseRun({ rdb, staticRoot, env: {
    AUTH_SECRET: authSecret, ADMIN_TOKEN: 'fixture-administrator-secret',
    DINGTALK_APP_KEY: 'fixture-app', DINGTALK_APP_SECRET: 'fixture-app-secret',
    WESHIRT_PUBLIC_ORIGIN: origin, WESHIRT_PROXY_HOSTS: gatewayHost, ...env,
  }, ...serviceOptions }, { hostname: '127.0.0.1', port: 0 })
  t.after(async () => {
    service.server.closeAllConnections()
    if (service.server.listening) await service.close()
    await rm(staticRoot, { recursive: true, force: true })
  })
  await once(service.server, 'listening')
  const request = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const outgoing = http.request({
      hostname: '127.0.0.1', port: service.server.address().port, path, method,
      headers: { host: gatewayHost, ...headers },
    }, incoming => {
      const status = incoming.statusCode
      const stream = method === 'HEAD' || [204, 304].includes(status) ? null : Readable.toWeb(incoming)
      if (!stream) incoming.resume()
      resolve(new Response(stream, { status, headers: incoming.headers }))
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
  return { calls, rows, service, request }
}

test('production serves guarded same-origin API and files with separate cache policies', async t => {
  const { request, calls } = await fixture(t)
  assert.deepEqual(await (await request('/healthz', { headers: { host: 'probe.invalid' } })).json(), { ok: true })
  const rejected = await request('/api/site', { headers: { host: 'other.invalid', 'x-forwarded-host': gatewayHost } })
  assert.equal(rejected.status, 421)
  assert.match(rejected.headers.get('x-event-id'), /^evt_[a-f0-9]{24}$/)
  assert.equal(calls.length, 0)
  for (const path of ['/', '/index.html', '/sw.js', '/manifest.json']) {
    const response = await request(path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-cache')
    assert.ok((await response.text()).length)
  }
  const asset = await request('/assets/index-abcdef.js')
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.equal(asset.headers.get('x-content-type-options'), 'nosniff')
  await asset.text()
  const manifest = await request('/updates/android/latest.json')
  assert.equal(manifest.headers.get('cache-control'), 'no-store')
  await manifest.text()
  const download = await request('/updates/android/' + apk, { headers: { range: 'bytes=0-6' } })
  assert.equal(download.status, 206)
  assert.equal(download.headers.get('content-type'), 'application/vnd.android.package-archive')
  assert.equal(download.headers.get('cache-control'), 'public, max-age=86400, immutable')
  assert.equal(await download.text(), 'fixture')
  const head = await request('/updates/android/' + apk, { method: 'HEAD' })
  assert.equal(head.headers.get('content-length'), '14')
  assert.equal(await head.text(), '')
  assert.equal((await request('/updates/android/missing.apk')).status, 404)
  assert.equal((await request('/__staging/sse')).status, 404)
  assert.equal((await request('/api/cron/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403)
  const site = await request('/api/site')
  assert.equal(site.status, 200)
  assert.equal(site.headers.get('cache-control'), 'no-store')
  assert.equal((await site.json()).schoolId, undefined)
  const userToken = await issueToken('fixture', authSecret)
  const me = await request('/api/auth/me', { headers: { authorization: 'Bearer ' + userToken } })
  assert.equal(me.status, 200)
  assert.equal((await me.json()).user.id, 'fixture')
})

test('DingTalk requests preserve secure canonical callback addresses and existing redirects', async t => {
  const { request } = await fixture(t)
  const headers = { forwarded: 'host=other.invalid;proto=http', 'x-forwarded-host': 'other.invalid', 'x-forwarded-proto': 'http' }
  const device = 'a'.repeat(32)
  const start = await request('/api/dingtalk/login-url?device=' + device, { headers })
  assert.equal(start.status, 200)
  const provider = new URL((await start.json()).url)
  assert.equal(provider.searchParams.get('redirect_uri'), origin + '/api/dingtalk/oauth-callback')
  assert.equal((await verifyTicket(provider.searchParams.get('state'), authSecret)).d, device)
  const callback = await request('/api/dingtalk/oauth-callback', { headers })
  assert.equal(callback.status, 302)
  assert.match(callback.headers.get('location'), /^https:\/\/laundry\.example\.invalid\/#\/login\?e=missing&eventId=evt_[a-f0-9]{24}&status=400$/)
  assert.equal(callback.headers.get('cache-control'), 'no-store')
  assert.equal((await request('/api/dingtalk/oauth-callback', { headers, method: 'HEAD' })).status, 204)
})

test('staging validates a private header and delivers two separate SSE chunks without invoking production services', { timeout: 5000 }, async t => {
  const { promise: next, resolve } = Promise.withResolvers()
  const { request, calls } = await fixture(t, { env: { WESHIRT_STAGING_SECRET: stagingSecret }, nextSmokeChunk: () => next })
  try {
    const headers = { authorization: 'Bearer ' + stagingSecret }
    assert.equal((await request('/')).status, 401)
    assert.equal((await request('/api/site', { headers: { authorization: 'Bearer ' + 'x'.repeat(stagingSecret.length) } })).status, 401)
    assert.equal((await request('/api/admin', { headers })).status, 404)
    assert.equal((await request('/api/messages?channel=unlisted', { headers })).status, 404)
    assert.equal((await request('/api/queue', { headers })).status, 404)
    assert.equal((await request('/api/queue?dorm=guiyuan&machineId=fixture', { headers })).status, 404)
    assert.equal((await request('/api/dingtalk/oauth-callback?code=fixture', { headers })).status, 404)
    assert.equal((await request('/api/cron/sync', { headers, method: 'POST' })).status, 405)
    const page = await request('/', { headers })
    assert.equal(page.headers.get('cache-control'), 'private, no-store')
    await page.text()
    assert.equal((await request('/api/site', { headers })).status, 200)
    const queue = await request('/api/queue?dorm=guiyuan', { headers })
    assert.equal(queue.status, 200)
    assert.deepEqual((await queue.json()).queue, [])
    assert.ok(calls.every(([name]) => /^weshirt_site_store_get(?:_many)?$/.test(name)))
    const response = await request('/__staging/sse', { headers })
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
    assert.equal(response.headers.get('x-accel-buffering'), 'no')
    assert.match(response.headers.get('cache-control'), /no-transform/)
    const reader = response.body.getReader()
    assert.equal(new TextDecoder().decode((await reader.read()).value), ': connected\n\n')
    resolve()
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'event: done\ndata: {"ok":true}\n\n')
    assert.equal((await reader.read()).done, true)
  } finally { resolve() }
})

test('background PG work survives the HTTP response and is drained before graceful shutdown', { timeout: 5000 }, async t => {
  const { promise: held, resolve } = Promise.withResolvers()
  const { promise: auditStarted, resolve: markStarted } = Promise.withResolvers()
  const { service, request, calls } = await fixture(t, {
    async beforeRpc(name, args) {
      if (name === 'weshirt_site_store_put' && args.p_key.startsWith('auditlog:')) { markStarted(); await held }
    },
  })
  try {
    const done = await request('/api/unknown')
    assert.equal(done.status, 404)
    await done.text()
    await auditStarted
    const shutdown = service.close()
    let closed = false
    void shutdown.then(() => { closed = true })
    await new Promise(resolveImmediate => setImmediate(resolveImmediate))
    assert.equal(closed, false)
    resolve()
    await shutdown
    assert.ok(calls.some(([name, args]) => name === 'weshirt_site_store_put' && args.p_key.startsWith('auditlog:')))
  } finally { resolve() }
})

test('absolute request targets with an unrecognized origin are rejected before reaching application routes', async t => {
  const { service, calls } = await fixture(t)
  const response = await new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: service.server.address().port,
      path: 'https://other.invalid/api/site', headers: { host: gatewayHost } }, resolve)
    req.on('error', reject)
  })
  response.resume()
  assert.equal(response.statusCode, 421)
  assert.equal(calls.length, 0)
})
