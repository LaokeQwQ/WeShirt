import test from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey } from 'node:crypto'
import {
  apnsCollapseId,
  apnsConfigFromEnv,
  buildApnsAlertRequest,
  buildApnsBackgroundRequest,
  buildApnsLiveActivityRequest,
  createApnsSender,
} from '../packages/core/apns.js'

async function makeKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  const pem = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'pem' }).toString()
  return { pair, pem }
}

test('apnsConfigFromEnv validates required Apple identifiers and rejects incomplete config', async () => {
  const { pem } = await makeKeyPair()
  assert.equal(apnsConfigFromEnv({}), null)
  assert.equal(apnsConfigFromEnv({ APNS_TEAM_ID: 'short', APNS_KEY_ID: 'KEY1234567', APNS_PRIVATE_KEY: pem }), null)
  const valid = apnsConfigFromEnv({
    APNS_TEAM_ID: 'TEAM123456',
    APNS_KEY_ID: 'KEY1234567',
    APNS_PRIVATE_KEY: pem.replace(/\n/g, '\\n'),
    APNS_ALLOW_SANDBOX: 'false',
  })
  assert.equal(valid.bundleId, 'com.laoke.weshirt')
  assert.equal(valid.allowSandbox, false)
  assert.ok(valid.privateKeyPem.includes('\n'))
})

test('apnsCollapseId groups ESTIMATED_END and TASK_FINISHED under task:<taskId>:end', () => {
  assert.equal(apnsCollapseId({ kind: 'ESTIMATED_END', taskId: 't_1', eventId: 'push_a' }), 'task:t_1:end')
  assert.equal(apnsCollapseId({ kind: 'TASK_FINISHED', taskId: 't_1', eventId: 'push_b' }), 'task:t_1:end')
  assert.equal(apnsCollapseId({ kind: 'QUEUE_THREE_MINUTES', taskId: 't_1', eventId: 'push_c' }), 'task:t_1:lead')
  assert.equal(apnsCollapseId({ kind: 'CHAT_MENTION', taskId: '', eventId: 'push_d' }), 'push_d')
})

test('alert payload omits mutable-content, sets time-sensitive for urgent kinds, and background sets content-available', () => {
  const urgent = buildApnsAlertRequest(
    { eventId: 'push_1', revision: '1', kind: 'TASK_FINISHED', title: '1 号机已完成', body: '请及时取衣', taskId: 't_1', finishAt: '2026-12-05T08:00:00.000Z', serverConfirmed: 'true' },
    { bundleId: 'com.laoke.weshirt', nowSec: 1764920000 }
  )
  assert.equal(urgent.headers['apns-push-type'], 'alert')
  assert.equal(urgent.headers['apns-topic'], 'com.laoke.weshirt')
  assert.equal(urgent.headers['apns-collapse-id'], 'task:t_1:end')
  assert.equal(urgent.payload.aps['mutable-content'], undefined)
  assert.equal(urgent.payload.aps['interruption-level'], 'time-sensitive')
  assert.equal(urgent.payload.weshirt.taskId, 't_1')

  const normal = buildApnsAlertRequest(
    { eventId: 'push_n', revision: '1', kind: 'ANNOUNCEMENT', title: '公告', body: '内容', taskId: '' },
    { bundleId: 'com.laoke.weshirt', nowSec: 1764920000 }
  )
  assert.equal(normal.payload.aps['interruption-level'], 'active')
  assert.equal(normal.payload.aps['mutable-content'], undefined)

  const silent = buildApnsBackgroundRequest(
    { eventId: 'push_2', revision: '1', kind: 'TASK_REGISTERED', taskId: 't_2' },
    { bundleId: 'com.laoke.weshirt', nowSec: 1764920000 }
  )
  assert.equal(silent.headers['apns-push-type'], 'background')
  assert.equal(silent.headers['apns-priority'], '5')
  assert.deepEqual(silent.payload.aps, { 'content-available': 1 })
})

test('live activity request builds liveactivity topic and start/update/end payloads with startAtEpoch and stale-date', () => {
  const start = buildApnsLiveActivityRequest(
    {
      event: 'start',
      attributes: { taskId: 't_1', machineId: '1F-01', machineName: '桂园 1 号洗衣机', kind: 'washer', dormBuilding: 'guiyuan' },
      contentState: { phase: 'running', startAtEpoch: 1764918000, endAtEpoch: 1764919800, completionConfirmed: false, timingSource: 'upstream', timeOffsetMinutes: 0, updatedAtEpoch: 1764918000 },
      alert: { title: '洗衣已开始', body: '预计 30 分钟后完成' },
    },
    { bundleId: 'com.laoke.weshirt', nowSec: 1764918000 }
  )
  assert.equal(start.headers['apns-push-type'], 'liveactivity')
  assert.equal(start.headers['apns-topic'], 'com.laoke.weshirt.push-type.liveactivity')
  assert.equal(start.payload.aps['attributes-type'], 'LaundryActivityAttributes')
  assert.equal(start.payload.aps['stale-date'], 1764919800)
  assert.equal(start.payload.aps['content-state'].startAtEpoch, 1764918000)

  const end = buildApnsLiveActivityRequest(
    {
      event: 'end',
      contentState: { phase: 'completed', completionConfirmed: true, updatedAtEpoch: 1764919900 },
      dismissalDate: 1764919900,
    },
    { bundleId: 'com.laoke.weshirt', nowSec: 1764919900 }
  )
  assert.equal(end.payload.aps.event, 'end')
  assert.equal(end.payload.aps['dismissal-date'], 1764919900)
  assert.equal(end.payload.aps['stale-date'], undefined)
})

test('createApnsSender signs ES256 JWT, caches 50 min, refreshes on ExpiredProviderToken, routes sandbox/prod, and marks 410/BadDeviceToken/DeviceTokenNotForTopic gone', async () => {
  const { pair, pem } = await makeKeyPair()
  let at = 1764920000_000
  const calls = []
  let nextResponse = { status: 403, body: { reason: 'ExpiredProviderToken' } }
  const sender = createApnsSender(
    { APNS_TEAM_ID: 'TEAM123456', APNS_KEY_ID: 'KEY1234567', APNS_PRIVATE_KEY: pem, APNS_BUNDLE_ID: 'com.laoke.weshirt', APNS_ALLOW_SANDBOX: 'true' },
    {
      now: () => at,
      send: async (origin, path, headers, body) => {
        calls.push({ origin, path, headers, body: JSON.parse(body) })
        const res = nextResponse
        if (res.status === 403) nextResponse = { status: 200, body: null }
        return res
      },
    }
  )

  const token = 'a'.repeat(64)
  const first = await sender.sendAlertOrBackground(token, { eventId: 'push_1', revision: '1', kind: 'ANNOUNCEMENT', title: '测试', body: '内容', taskId: '' }, { environment: 'sandbox' })
  assert.equal(first.ok, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].origin, 'https://api.sandbox.push.apple.com')
  assert.equal(calls[0].path, '/3/device/' + token)

  const jwt = calls[1].headers.authorization.replace(/^bearer /i, '')
  const [h, p, s] = jwt.split('.')
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEY1234567' })
  assert.equal(JSON.parse(Buffer.from(p, 'base64url')).iss, 'TEAM123456')
  const validSig = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, Buffer.from(s, 'base64url'), new TextEncoder().encode(`${h}.${p}`))
  assert.equal(validSig, true)

  nextResponse = { status: 410, body: { reason: 'Unregistered' } }
  const gone410 = await sender.sendAlertOrBackground(token, { eventId: 'push_2', revision: '1', kind: 'ANNOUNCEMENT', title: '测试', body: '内容', taskId: '' }, { environment: 'production' })
  assert.equal(gone410.ok, false)
  assert.equal(gone410.gone, true)
  assert.equal(calls[2].origin, 'https://api.push.apple.com')
  assert.equal(calls[2].headers.authorization, calls[1].headers.authorization)

  nextResponse = { status: 400, body: { reason: 'BadDeviceToken' } }
  assert.equal((await sender.sendAlertOrBackground(token, { eventId: 'push_3', revision: '1', kind: 'ANNOUNCEMENT', title: '测试', body: '内容', taskId: '' }, { environment: 'production' })).gone, true)

  nextResponse = { status: 400, body: { reason: 'DeviceTokenNotForTopic' } }
  assert.equal((await sender.sendAlertOrBackground(token, { eventId: 'push_4', revision: '1', kind: 'ANNOUNCEMENT', title: '测试', body: '内容', taskId: '' }, { environment: 'production' })).gone, true)

  at += 51 * 60_000
  nextResponse = { status: 200, body: null }
  assert.equal((await sender.sendAlertOrBackground(token, { eventId: 'push_5', revision: '1', kind: 'ANNOUNCEMENT', title: '测试', body: '内容', taskId: '' }, { environment: 'production' })).ok, true)
  assert.notEqual(calls.at(-1).headers.authorization, calls[1].headers.authorization)

  const prodOnly = createApnsSender(
    { APNS_TEAM_ID: 'TEAM123456', APNS_KEY_ID: 'KEY1234567', APNS_PRIVATE_KEY: pem, APNS_ALLOW_SANDBOX: 'false' },
    { now: () => at, send: async () => { throw new Error('must not send to sandbox') } }
  )
  const blocked = await prodOnly.sendAlertOrBackground(token, { eventId: 'push_6', revision: '1', kind: 'ANNOUNCEMENT', title: '测试', body: '内容', taskId: '' }, { environment: 'sandbox' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'sandbox_disabled')
})
