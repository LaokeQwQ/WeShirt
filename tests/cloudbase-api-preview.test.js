import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApiPreviewHandler, readOnlyDatabase } from '../tools/cloudbase-fn/weshirt-api-preview/handler.mjs'

const secret = 'synthetic_preview_bearer_of_sufficient_length'
const headers = { authorization: 'Bearer ' + secret }
const get = (queryStringParameters, overrides = {}) => ({
  httpMethod: 'GET', headers, queryStringParameters, ...overrides,
})
const record = (result) => ({ data: { protocolVersion: 1, ok: true, result } })

function fixture(overrides = {}) {
  const calls = []
  const data = new Map([
    ['meta:site', { name: 'Preview fixture', schoolId: 'private-school-id', buildings: [{ code: 'test', name: 'Preview building' }] }],
    ['messages:preview-building', [
      { id: 'visible', channel: 'public', userId: 'uid', text: 'Public message' },
      { id: 'private', channel: 'test', userId: 'uid', text: 'Private message' },
      { id: 'machine', channel: 'public', userId: 'uid', machineId: 'machine-1', text: 'Machine-only message' },
    ]],
    ['user:uid', { id: 'uid', nick: 'Fixture', phone: 'private-phone' }],
    ['machines:preview-building', { board: {
      updatedAt: new Date().toISOString(),
      floors: [{ code: '1', machines: [{ id: 'test-1', name: 'Fixture washer', state: 'idle', dormBuilding: 'test' }] }],
    } }],
  ])
  const read = key => data.has(key) ? { found: true, value: data.get(key) } : { found: false }
  const rdb = {
    async rpc(name, args) {
      calls.push({ name, args })
      if (name === 'weshirt_site_store_get') return record(read(args.p_key))
      if (name === 'weshirt_site_store_get_many') return record(args.p_keys.map(read))
      if (name === 'weshirt_mobile_atomic_get') return record(null)
      throw new Error('unexpected procedure')
    },
  }
  const env = { WESHIRT_PREVIEW_SECRET: secret, BUILDING_ID: 'preview-building', HAIER_MODE: 'live', ...overrides }
  return { handler: createApiPreviewHandler({ rdb, env }), calls, rdb }
}

test('preview requires a distinct bearer and fails closed without a valid secret', async () => {
  const { handler, calls } = fixture()
  for (const value of [{}, { cookie: headers.authorization }, { authorization: 'Bearer invalid' }, { ...headers, Authorization: headers.authorization }]) {
    const result = await handler(get({ route: 'health' }, { headers: value }))
    assert.equal(result.statusCode, 401)
    assert.match(result.headers['X-Event-ID'], /^evt_[a-f0-9]{24}$/)
    assert.equal(JSON.parse(result.body).error.eventId, result.headers['X-Event-ID'])
  }
  assert.equal((await fixture({ WESHIRT_PREVIEW_SECRET: undefined }).handler(get({ route: 'health' }))).statusCode, 503)
  assert.deepEqual(calls, [])
})

test('preview rejects writes and limits route plus query combinations', async () => {
  const { handler, calls } = fixture()
  assert.equal((await handler(get({ route: 'site' }, { httpMethod: 'POST' }))).statusCode, 405)
  const rejected = [
    { route: '/api/admin/site' },
    { route: ['health', 'site'] },
    { route: 'health', token: 'injected-admin' },
    { route: 'messages', machineId: 'machine-1' },
    { route: 'messages', channel: 'test' },
    { route: 'messages', limit: ['1', '2'] },
    { route: 'tasks' },
    { route: 'machines' },
    { route: 'machines', dorm: 'test', building: 'override' },
  ]
  for (const query of rejected) assert.equal((await handler(get(query))).statusCode, 404)
  assert.deepEqual(calls, [])
})

test('machine preview projects the requested dorm with no sync or calibration writes', async () => {
  const { handler, calls } = fixture()
  const result = await handler(get({ route: 'machines', dorm: 'test' }))
  assert.equal(result.statusCode, 200)
  assert.equal(JSON.parse(result.body).board.dormBuilding, 'test')
  assert.equal(JSON.parse(result.body).board.total, 1)
  assert.ok(calls.some(({ name }) => name === 'weshirt_mobile_atomic_get'))
  assert.ok(calls.every(({ name }) => ['weshirt_site_store_get', 'weshirt_site_store_get_many', 'weshirt_mobile_atomic_get'].includes(name)))
})

test('production board mode disables all other preview routes and requires its service credential', async () => {
  const { handler, calls } = fixture({ WESHIRT_BOARD_ONLY: 'true', WESHIRT_PREVIEW_PUBLIC_HEALTH: 'true' })
  for (const route of ['health', 'site', 'channels', 'messages']) {
    assert.equal((await handler(get({ route }))).statusCode, 404)
  }
  const query = { route: 'machines', dorm: 'test' }
  assert.equal((await handler(get(query, { headers: {} }))).statusCode, 401)
  assert.deepEqual(calls, [])
  assert.equal((await handler(get(query))).statusCode, 200)
})

test('public board serves only a specified anonymous dorm and permits the configured browser origin', async () => {
  const origin = 'https://laundry.example'
  const { handler, calls } = fixture({ WESHIRT_PUBLIC_BOARD_ORIGIN: origin, WESHIRT_PREVIEW_PUBLIC_HEALTH: 'true' })
  const valid = { route: 'machines', dorm: 'test' }
  assert.equal((await handler(get(valid, { headers: { Origin: 'https://elsewhere.example' } }))).statusCode, 403)
  assert.equal((await handler(get({ route: 'site' }, { headers: { Origin: origin } }))).statusCode, 404)
  assert.equal((await handler(get({ ...valid, token: 'injected' }, { headers: { Origin: origin } }))).statusCode, 404)
  assert.equal((await handler(get(valid, { httpMethod: 'POST', headers: { Origin: origin } }))).statusCode, 405)
  assert.deepEqual(calls, [])
  const native = await handler(get(valid, { headers: {} }))
  assert.equal(native.statusCode, 200)
  assert.equal(native.headers['Access-Control-Allow-Origin'], undefined)
  const browser = await handler(get(valid, { headers: { Origin: origin } }))
  assert.equal(browser.statusCode, 200)
  assert.equal(browser.headers['Access-Control-Allow-Origin'], origin)
  assert.equal(browser.headers['Access-Control-Allow-Credentials'], undefined)
  assert.deepEqual(JSON.parse(browser.body).board, JSON.parse(native.body).board)
})

test('preview uses the public projection and strips caller credentials at the app boundary', async () => {
  const { handler, calls } = fixture()
  const site = await handler(get({ route: 'site' }, { headers: { ...headers, 'X-Admin-Token': 'admin', Cookie: 'secret=private' } }))
  assert.equal(site.statusCode, 200)
  assert.equal(JSON.parse(site.body).name, 'Preview fixture')
  assert.doesNotMatch(site.body, /schoolId|private-school-id/)
  assert.equal(site.headers['Cache-Control'], 'private, no-store')
  assert.match(site.headers['Server-Timing'], /^application;dur=\d+(\.\d+)?$/)
  const directory = await handler(get({ route: 'channels' }))
  assert.equal(directory.statusCode, 200)
  assert.deepEqual(JSON.parse(directory.body).channels.map(entry => entry.code), ['public'])
  const messages = await handler({ requestContext: { http: { method: 'GET' } }, headers, rawQueryString: 'route=messages&limit=1' })
  assert.equal(messages.statusCode, 200)
  assert.deepEqual(JSON.parse(messages.body).messages.map(entry => entry.id), ['visible'])
  assert.doesNotMatch(messages.body, /private-phone|Private message|Machine-only|authorId/)
  assert.ok(calls.length > 0)
  assert.ok(calls.every(({ name }) => ['weshirt_site_store_get', 'weshirt_site_store_get_many'].includes(name)))
})

test('only opted-in bare liveness is public, and HEAD has no body', async () => {
  const { handler, calls } = fixture({ WESHIRT_PREVIEW_PUBLIC_HEALTH: 'true' })
  const health = await handler(get({ route: 'health' }, { headers: {} }))
  assert.equal(health.statusCode, 200)
  assert.deepEqual(JSON.parse(health.body), { ok: true })
  assert.equal((await handler(get({ route: 'site' }, { headers: {} }))).statusCode, 401)
  const head = await handler(get({ route: 'site' }, { httpMethod: 'HEAD' }))
  assert.equal(head.statusCode, 200)
  assert.equal(head.body, '')
  assert.equal(calls.length, 1)
})

test('database wrapper blocks all unknown and mutation procedures', async () => {
  const { rdb, calls } = fixture()
  const database = readOnlyDatabase(rdb)
  for (const method of ['weshirt_site_store_put', 'weshirt_site_store_delete', 'weshirt_mobile_atomic_cas', 'arbitrary_query']) {
    assert.throws(() => database.rpc(method, {}), /preview_write_blocked/)
  }
  assert.deepEqual(calls, [])
  await database.rpc('weshirt_site_store_get', { p_key: 'meta:site' })
  assert.equal(calls.length, 1)
})
