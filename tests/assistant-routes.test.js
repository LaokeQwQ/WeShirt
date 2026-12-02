import test from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { createMemoryStore } from '../packages/core/store.js'
import { beijingDay } from '../packages/core/assistant.js'
import { registerAssistantRoutes, pruneAssistantStorage, deleteAssistantUserData } from '../server/assistant.js'

const env = { AUTH_SECRET: 'assistant-test-secret-at-least-16', ASSISTANT_ENABLED: 'true', ASSISTANT_MODEL: 'mock', ASSISTANT_API_KEY: 'keep-server-only' }
const result = (reply = '洗衣建议') => new Response(JSON.stringify({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }] }))
const board = { updatedAt: new Date().toISOString(), floors: [{ code: '1F', machines: [{ id: '1F-01', name: '桂园一号', state: 'idle', holder: { nick: '不能上传的其他用户' } }, { id: 'liu-1', name: '柳园一号', state: 'idle' }] }] }

async function fixture(options = {}) {
  const store = options.store || createMemoryStore()
  await store.put('user:u_a', { id: 'u_a', nick: '甲', dormBuilding: 'guiyuan' })
  await store.put('user:u_b', { id: 'u_b', nick: '乙', dormBuilding: 'liuyuan' })
  const app = new Hono()
  registerAssistantRoutes(app, { store, env: options.env ?? env, authenticate: async (c) => c.req.header('x-user'), checkAdmin: async (c) => c.req.header('x-admin') === 'yes', getBoard: options.getBoard || (async () => board), fetchImpl: options.fetchImpl || (async () => result()) })
  async function req(path, body, method = body === undefined ? 'GET' : 'POST', user = 'u_a', admin = false) {
    const response = await app.request(path, { method, headers: { ...(user ? { 'x-user': user } : {}), ...(admin ? { 'x-admin': 'yes' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null
    return { status: response.status, data }
  }
  const issueMcp = (user = 'u_a') => req('/api/assistant/mcp-token', undefined, 'POST', user)
  return { store, app, req, issueMcp }
}

async function mcpRequest(app, token, body) {
  const response = await app.request('/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  return { status: response.status, data: response.status === 202 ? null : await response.json(), headers: response.headers }
}

test('chat requires real stored identity, enabled configuration and bound dorm; no outbound call when closed', async () => {
  let calls = 0
  const { req, store } = await fixture({ env: {}, fetchImpl: async () => { calls++; return result() } })
  assert.equal((await req('/api/assistant/chat', { input: 'hi' }, 'POST', null)).status, 401)
  assert.equal((await req('/api/assistant/chat', { input: 'hi' }, 'POST', 'forged')).status, 401)
  assert.equal((await req('/api/assistant/chat', { input: 'hi' })).status, 503)
  assert.equal(calls, 0)
  const ready = await fixture()
  await ready.store.put('user:u_a', { id: 'u_a', dormBuilding: null })
  assert.equal((await ready.req('/api/assistant/chat', { input: 'hi' })).status, 409)
  assert.equal(await store.get('assistant:usage:u_a', null), null)
})

test('admin config is protected, write-only key updates preserve existing and invalid patch cannot mutate saved object', async () => {
  const { req, store } = await fixture()
  assert.equal((await req('/api/admin/assistant')).status, 401)
  const saved = await req('/api/admin/assistant', { apiKey: 'new-key-secret', model: 'other' }, 'PATCH', 'u_a', true)
  assert.equal(saved.status, 200)
  assert.equal(JSON.stringify(saved.data).includes('new-key-secret'), false)
  assert.equal(saved.data.keyConfigured, true)
  const invalid = await req('/api/admin/assistant', { model: 'not-saved', endpoint: 'https://127.0.0.1' }, 'PATCH', 'u_a', true)
  assert.equal(invalid.status, 400)
  assert.equal((await store.get('assistant:config')).model, 'other')
  assert.equal((await req('/api/admin/assistant', undefined, 'GET', 'u_a', true)).data.apiKey, undefined)
})

test('invalid input and client-selected skills are rejected before quota is consumed', async () => {
  const { req, store } = await fixture()
  for (const body of [{ input: '' }, { input: 'a'.repeat(1001) }, { input: 'hi', userId: 'u_b' }, { input: 'hi', skillId: 'builtin-idle' }, { input: 'hi', skillId: '' }]) {
    assert.equal((await req('/api/assistant/chat', body)).status, 400)
  }
  assert.equal(await store.get('assistant:usage:u_a', null), null)
  assert.equal((await req('/api/assistant/chat', { input: 'hi', skillId: null })).status, 200)
})

test('daily count persists across router recreation; minute rate and daily bound enforced separately', async () => {
  const { req, store } = await fixture()
  await store.put('assistant:config',{dailyLimit:20,minuteLimit:3})
  for (let i = 0; i < 3; i++) assert.equal((await req('/api/assistant/chat', { input: 'hi' })).status, 200)
  assert.equal((await req('/api/assistant/chat', { input: 'too fast' })).status, 429)
  const old = await store.get('assistant:usage:u_a')
  await store.put('assistant:usage:u_a', { ...old, count: 20, minute: old.minute - 1 })
  const second = await fixture({ store })
  assert.equal((await second.req('/api/assistant/chat', { input: 'new instance' })).status, 429)
  assert.equal((await second.req('/api/assistant/status')).data.usage.dailyRemaining, 0)
  await store.put('assistant:usage:u_a', { day: '2000-01-01', count: 20 })
  assert.equal((await second.req('/api/assistant/chat', { input: 'new day' })).status, 200)
  assert.equal((await store.get('assistant:usage:u_a')).day, beijingDay())
})

test('one concurrent chat per user, isolated from another user; failure counts bounded attempt and releases slot', async () => {
  let release, started
  const began = new Promise((resolve) => { started = resolve })
  const wait = new Promise((resolve) => { release = resolve })
  const { req } = await fixture({ fetchImpl: async () => { started(); await wait; return result() } })
  const first = req('/api/assistant/chat', { input: 'first' })
  await began
  assert.equal((await req('/api/assistant/chat', { input: 'duplicate' })).status, 429)
  release()
  assert.equal((await first).status, 200)
  assert.equal((await req('/api/assistant/chat', { input: 'other' }, 'POST', 'u_b')).status, 200)
  const failing = await fixture({ fetchImpl: async () => { throw new Error('keep-server-only') } })
  const failed = await failing.req('/api/assistant/chat', { input: 'first' })
  assert.equal(failed.status, 502)
  assert.equal(JSON.stringify(failed).includes('keep-server-only'), false)
  assert.equal((await failing.req('/api/assistant/status')).data.usage.used, 1)
  assert.equal((await failing.req('/api/assistant/chat', { input: 'retry' })).status, 502)
})

test('memory is opt in, own tasks only, disabled note excluded from model, delete forgets old habits', async () => {
  const payloads = []
  const { req, store } = await fixture({ fetchImpl: async (_, options) => { payloads.push(JSON.parse(options.body)); return result() } })
  const startAt = new Date(Date.now() - 1000).toISOString()
  await store.put('tasks:u_a', [{ kind: 'washer', startAt }])
  await store.put('tasks:u_b', [{ kind: 'washer', startAt }, { kind: 'washer', startAt }])
  assert.equal((await req('/api/assistant/memory')).data.enabled, false)
  await req('/api/assistant/memory', { enabled: true, note: '只用冷水，私密备注' }, 'PATCH')
  assert.equal((await req('/api/assistant/memory')).data.habits.count, 1)
  assert.equal((await req('/api/assistant/memory', undefined, 'GET', 'u_b')).data.note, '')
  await req('/api/assistant/chat', { input: '建议' })
  assert.doesNotMatch(payloads[0].instructions, /私密备注/)
  assert.equal(payloads[0].input.at(-1).role, 'user')
  assert.match(payloads[0].input.at(-1).content, /附加参考资料.*私密备注/)
  assert.doesNotMatch(JSON.stringify(payloads[0]), /不能上传的其他用户/)
  await req('/api/assistant/memory', { enabled: false }, 'PATCH')
  await req('/api/assistant/chat', { input: '建议' })
  assert.equal(payloads[1].instructions, payloads[0].instructions)
  assert.doesNotMatch(JSON.stringify(payloads[1]), /私密备注/)
  assert.equal((await req('/api/assistant/memory', { note: 'x'.repeat(501) }, 'PATCH')).status, 400)
  await req('/api/assistant/memory', undefined, 'DELETE')
  await req('/api/assistant/memory', { enabled: true }, 'PATCH')
  const cleared = (await req('/api/assistant/memory')).data
  assert.equal(cleared.note, '')
  assert.equal(cleared.habits.count, 0)
})

test('tool can only see current bound dorm and sends no other occupant data', async () => {
  const calls = []
  const { req } = await fixture({ getBoard: async (scope) => { assert.deepEqual(scope, { userId: 'u_a', dormBuilding: 'guiyuan' }); return board }, fetchImpl: async (_, options) => { const input = JSON.parse(options.body); calls.push(input); return calls.length === 1 ? new Response(JSON.stringify({ output: [{ type: 'function_call', name: 'get_machine_status', call_id: 'same-id', arguments: '{"kind":"all"}' }] })) : result('桂园有空闲机器') } })
  assert.equal((await req('/api/assistant/chat', { input: '空闲机器' })).status, 200)
  const output = calls[1].input.find((item) => item.type === 'function_call_output')
  assert.equal(JSON.parse(output.output).machines.length, 1)
  assert.equal(output.output.includes('柳园'), false)
  assert.equal(output.output.includes('不能上传的其他用户'), false)
})

test('custom skill listing, writing, sharing and importing routes are unavailable', async () => {
  const { req } = await fixture()
  assert.equal((await req('/api/assistant/skills')).status, 404)
  assert.equal((await req('/api/assistant/skills', { title: '午后安排', prompt: '安排午后洗衣' })).status, 404)
  assert.equal((await req('/api/assistant/skills/old-id', undefined, 'DELETE')).status, 404)
  assert.equal((await req('/api/assistant/skills/old-id/share', {})).status, 404)
  assert.equal((await req('/api/assistant/skills/import', { ticket: 'fixture' })).status, 404)
})

test('omitting the conversation ID starts a new turn and keeps saved archive access and expiry', async () => {
  let sent
  const { req, store } = await fixture({ fetchImpl: async (_, options) => { sent = JSON.parse(options.body); return result() } })
  const at = new Date().toISOString()
  await store.put('assistant:history:u_a', Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `旧消息 ${i}`, at })))
  await store.put('assistant:history:u_b', [{ role: 'user', content: 'other-secret', at }])
  const turn = await req('/api/assistant/chat', { input: 'new' })
  assert.equal(turn.status, 200)
  assert.deepEqual(sent.input, [{ role: 'user', content: 'new' }])
  assert.deepEqual(turn.data.messages.map(message => message.content), ['new', '洗衣建议'])
  const archive = (await req('/api/assistant/history')).data.messages
  assert.equal(archive.length, 22)
  assert.equal(archive[0].content, '旧消息 0')
  assert.doesNotMatch(JSON.stringify(archive), /other-secret/)
  await store.put('assistant:history:inactive', [{ role: 'user', content: 'expired', at: '2000-01-01T00:00:00Z' }])
  assert.equal((await pruneAssistantStorage(store)).pruned, 1)
  assert.equal(await store.get('assistant:history:inactive', null), null)
  await req('/api/assistant/history', undefined, 'DELETE')
  assert.equal((await req('/api/assistant/history')).data.messages.length, 0)
  await deleteAssistantUserData(store, 'u_a')
  assert.equal(await store.get('assistant:usage:u_a', null), null)
})

test('reading history filters expired data without depending on a storage write', async () => {
  const { req, store } = await fixture()
  const expired = { role: 'user', content: 'expired', at: '2000-01-01T00:00:00.000Z' }
  const recent = { role: 'assistant', content: 'current', at: new Date().toISOString() }
  await store.put('assistant:history:u_a', [expired, recent])
  const put = store.put
  store.put = async () => { throw new Error('write unavailable') }
  try {
    const response = await req('/api/assistant/history')
    assert.equal(response.status, 200)
    assert.deepEqual(response.data.messages, [recent])
  } finally { store.put = put }
  assert.equal((await pruneAssistantStorage(store)).pruned, 1)
  assert.deepEqual(await store.get('assistant:history:u_a'), [recent])
})

test('new visits isolate old chat from both model and stream reply while the saved archive stays available', async () => {
  const sent = []
  const { req, store } = await fixture({ fetchImpl: async (_, options) => { sent.push(JSON.parse(options.body)); return result() } })
  const a = crypto.randomUUID(), b = crypto.randomUUID()
  const at = new Date().toISOString()
  await store.put('assistant:history:u_a', [{ role: 'user', content: 'old context', at }])
  await store.put('assistant:history:u_b', [{ role: 'user', content: 'another account', at, conversationId: a }])
  const ask = async (input, conversationId) => {
    const response = await req('/api/assistant/chat', { input, conversationId })
    assert.equal(response.status, 200)
    assert.ok(response.data.messages.every(message => !message.conversationId))
    return response.data.messages
  }
  assert.equal((await ask('visit one', a)).length, 2)
  assert.equal((await ask('visit two', b)).length, 2)
  assert.equal((await ask('follow-up one', a)).length, 4)
  assert.doesNotMatch(JSON.stringify(sent[0]), /old context|another account/)
  assert.doesNotMatch(JSON.stringify(sent[1]), /visit one|old context|another account/)
  assert.match(JSON.stringify(sent[2]), /visit one/)
  assert.doesNotMatch(JSON.stringify(sent[2]), /visit two|old context|another account/)
  assert.equal((await req('/api/assistant/chat', { input: 'bad', conversationId: 'wrong' })).status, 400)
  const archive = (await req('/api/assistant/history')).data.messages
  assert.equal(archive.length, 7)
  assert.ok(archive.every(message => !message.conversationId))
  assert.equal((await pruneAssistantStorage(store)).pruned, 0)
})

test('MCP issues one-time credentials, revokes them on each reset, and restores the quota by Beijing month', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T15:59:58Z') })
  const { app, req, issueMcp, store } = await fixture()
  const tools = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  const status = async (user = 'u_a') => (await req('/api/assistant/mcp-token', undefined, 'GET', user)).data

  const missing = await mcpRequest(app, null, tools)
  assert.equal(missing.status, 401)
  assert.equal(missing.data.error.code, -32001)
  assert.match(missing.headers.get('www-authenticate'), /^Bearer\b/)
  assert.equal((await app.request('/api/mcp')).status, 401)
  assert.equal((await issueMcp(null)).status, 401)
  assert.deepEqual(await status(), { issued: false, resetsRemaining: 5 })

  const initial = await issueMcp()
  assert.equal(initial.status, 200)
  let { token } = initial.data
  assert.match(token, /^ws_mcp\./)
  assert.equal(initial.data.resetsRemaining, 5)
  assert.equal((await mcpRequest(app, token, tools)).status, 200)
  assert.deepEqual(await status(), { issued: true, resetsRemaining: 5 })
  assert.deepEqual(await status('u_b'), { issued: false, resetsRemaining: 5 })
  assert.ok(!(JSON.stringify(await store.get('assistant:mcp-credential:u_a')).includes(token)))

  for (let remaining = 4; remaining >= 0; remaining--) {
    const rotated = await issueMcp()
    assert.equal(rotated.status, 200)
    assert.equal(rotated.data.resetsRemaining, remaining)
    assert.notEqual(rotated.data.token, token)
    assert.equal((await mcpRequest(app, token, tools)).status, 401)
    token = rotated.data.token
    assert.equal((await mcpRequest(app, token, tools)).status, 200)
    assert.deepEqual(await status(), { issued: true, resetsRemaining: remaining })
  }
  const limited = await issueMcp()
  assert.equal(limited.status, 429)
  assert.equal(limited.data.error.code, 'mcp_reset_limit')
  assert.equal((await mcpRequest(app, token, tools)).status, 200)

  t.mock.timers.setTime(Date.parse('2026-11-30T16:00:00Z'))
  assert.deepEqual(await status(), { issued: true, resetsRemaining: 5 })
  assert.equal((await mcpRequest(app, token, tools)).status, 200)
  const nextMonth = await issueMcp()
  assert.equal(nextMonth.status, 200)
  assert.equal(nextMonth.data.resetsRemaining, 4)
  assert.equal((await mcpRequest(app, token, tools)).status, 401)
  assert.equal((await mcpRequest(app, nextMonth.data.token, tools)).status, 200)
  await deleteAssistantUserData(store, 'u_a')
  assert.equal((await mcpRequest(app, nextMonth.data.token, tools)).status, 401)
})

test('MCP initializes and advertises readonly tools independent of LLM configuration', async () => {
  const { app, issueMcp } = await fixture({ env: {} })
  const { data: { token } } = await issueMcp()
  const rpc = body => mcpRequest(app, token, body)
  const initialized = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
  assert.equal(initialized.data.result.protocolVersion, '2025-06-18')
  assert.ok(initialized.data.result.capabilities.tools)
  assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  const tools = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.deepEqual(tools.data.result.tools.map(tool => tool.name), ['get_machine_status', 'get_my_laundry'])
  assert.ok(tools.data.result.tools.every(tool => tool.annotations.readOnlyHint === true))
  const called = await rpc({ jsonrpc: '2.0', id: 'call', method: 'tools/call', params: { name: 'get_machine_status', arguments: { kind: 'all' } } })
  const status = JSON.parse(called.data.result.content[0].text)
  assert.equal(status.dormBuilding, 'guiyuan')
  assert.equal(status.machines.length, 1)
})

test('MCP own laundry separates current and retained history, honoring scope and device time', async () => {
  const now = Date.now(), iso = minutes => new Date(now + minutes * 60000).toISOString()
  const first = { id: 'current-own', machineId: '1F-01', machineName: '本人的机器', note: '不要传给助手的备注', startAt: iso(-31), endAt: iso(-1) }
  const archived = { id: 'archived-own', machineId: '1F-01', machineName: '归档洗衣', startAt: iso(-4*1440), endAt: iso(-4*1440+35), takenAt: iso(-4*1440+40), done: true }
  const { app, issueMcp, store } = await fixture({ getBoard: async () => ({
    updatedAt: iso(0), floors: [{ machines: [
      { id: '1F-01', name: '本楼机器', kind: 'washer', state: 'occupied', platformFinishAt: iso(26), finishAt: iso(28), timeOffsetMinutes: 2 },
      { id: 'outside', name: '另一栋机器', dormBuilding: 'liuyuan', kind: 'dryer', state: 'idle' },
    ] }],
  }) })
  await store.put('tasks:u_a', [
    first, archived,
    { ...archived, id: 'other-dorm', machineId: 'outside', machineName: '超出楼栋权限' },
    { ...archived, id: 'expired', startAt: iso(-15*1440), endAt: iso(-15*1440+30), machineName: '超过保留期' },
    { ...first, id: 'cancelled', cancelled: true, machineName: '已取消' },
    { ...first, id: 'foreign', userId: 'u_b', machineName: '其他人的私有记录' },
  ])
  await store.put('tasks:u_b', [{ ...first, machineName: '他人存储分区' }])
  await store.put('occupancy:b1', { '1F-01': { userId: 'u_a', taskId: first.id } })
  await store.put('access:user:u_a', { permissions: { tasks: { viewBuildings: ['guiyuan'], operateBuildings: ['guiyuan'] } } })
  const { data: { token } } = await issueMcp()
  const rpc = body => mcpRequest(app, token, body)
  const query = scope => rpc({ jsonrpc: '2.0', id: scope, method: 'tools/call', params: { name: 'get_my_laundry', arguments: { scope } } })
  const currentResponse = await query('current')
  const current = JSON.parse(currentResponse.data.result.content[0].text)
  assert.equal(current.records.length, 1)
  assert.equal(current.records[0].remainingMinutes, 28)
  assert.equal(current.records[0].finishAt, iso(28))
  assert.equal(current.records[0].timingSource, 'upstream')
  const history = JSON.parse((await query('history')).data.result.content[0].text)
  assert.deepEqual(history.records.map(row => [row.machineName, row.takenAt, row.state]), [['归档洗衣', archived.takenAt, 'taken']])
  const full = (await query('all')).data.result.content[0].text
  for (const hidden of ['备注', '超出楼栋权限', '超过保留期', '已取消', '其他人的私有记录', '他人存储分区', 'current-own', 'u_a', 'u_b']) assert.equal(full.includes(hidden), false)
  await store.put('occupancy:b1', { '1F-01': { userId: 'u_b', taskId: 'replacement' } })
  const unmatched = JSON.parse((await query('current')).data.result.content[0].text).records[0]
  assert.equal(unmatched.finishAt, first.endAt)
  assert.equal(unmatched.remainingMinutes, null)
  await store.put('access:user:u_a', { permissions: { tasks: { view: false, operate: false } } })
  assert.equal((await query('all')).data.result.isError, true)
  const attacked = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_my_laundry', arguments: { scope: 'all', userId: 'u_b' } } })
  assert.equal(attacked.data.error.code, -32602)
})

test('MCP uses JSONRPC error codes, rejects unknown and writing tools, and rate limits', async () => {
  const { issueMcp, app, store } = await fixture()
  const { data: { token } } = await issueMcp()
  const rpc = body => mcpRequest(app, token, body)
  const malformed = await app.request('/api/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{' })
  assert.equal((await malformed.json()).error.code, -32700)
  assert.equal((await rpc({ id: 1, method: 'tools/list' })).data.error.code, -32600)
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'unknown' })).data.error.code, -32601)
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'register_task', arguments: { kind: 'all' } } })).data.error.code, -32602)
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_machine_status', arguments: { kind: 'all', dormBuilding: 'liuyuan' } } })).data.error.code, -32602)
  await store.put('assistant:mcp:u_a', { minute: Math.floor(Date.now() / 60000), count: 20 })
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 429)
})
