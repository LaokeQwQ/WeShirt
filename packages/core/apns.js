const enc = new TextEncoder()
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const APNS_PRODUCTION_ORIGIN = 'https://api.push.apple.com'
const APNS_SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com'
const JWT_CACHE_MS = 50 * 60 * 1000
const REQUEST_TIMEOUT_MS = 8000

export const APNS_TOKEN_RE = /^[0-9a-fA-F]{64,256}$/

export function apnsConfigFromEnv(env = {}) {
  const teamId = typeof env.APNS_TEAM_ID === 'string' ? env.APNS_TEAM_ID.trim() : ''
  const keyId = typeof env.APNS_KEY_ID === 'string' ? env.APNS_KEY_ID.trim() : ''
  const rawKey = typeof env.APNS_PRIVATE_KEY === 'string' ? env.APNS_PRIVATE_KEY.replace(/\\n/g, '\n').trim() : ''
  const bundleId = typeof env.APNS_BUNDLE_ID === 'string' && env.APNS_BUNDLE_ID.trim()
    ? env.APNS_BUNDLE_ID.trim() : 'com.laoke.weshirt'
  if (!/^[A-Z0-9]{10}$/.test(teamId) || !/^[A-Z0-9]{10}$/.test(keyId) || !rawKey.includes('BEGIN PRIVATE KEY') || !/^[A-Za-z0-9.-]{3,128}$/.test(bundleId)) {
    return null
  }
  return { teamId, keyId, privateKeyPem: rawKey, bundleId, allowSandbox: env.APNS_ALLOW_SANDBOX !== 'false' }
}

export function apnsCollapseId(data = {}) {
  const taskId = typeof data.taskId === 'string' && data.taskId ? data.taskId : ''
  if (taskId && (data.kind === 'ESTIMATED_END' || data.kind === 'TASK_FINISHED')) return `task:${taskId}:end`.slice(0, 64)
  if (taskId && data.kind === 'QUEUE_THREE_MINUTES') return `task:${taskId}:lead`.slice(0, 64)
  return String(data.eventId || 'weshirt').slice(0, 64)
}

export function buildApnsAlertRequest(data = {}, { bundleId, nowSec }) {
  const urgent = ['TASK_FINISHED', 'QUEUE_THREE_MINUTES', 'PICKUP_REQUEST'].includes(data.kind)
  const headers = {
    'apns-push-type': 'alert',
    'apns-topic': bundleId,
    'apns-priority': '10',
    'apns-expiration': String(nowSec + 3600),
    'apns-collapse-id': apnsCollapseId(data),
  }
  const payload = {
    aps: {
      alert: { title: data.title || 'WeShirt 提醒', body: data.body || '打开应用查看最新状态' },
      sound: 'default',
      'interruption-level': urgent ? 'time-sensitive' : 'active',
      ...(data.taskId ? { 'thread-id': `laundry:${data.taskId}` } : {}),
    },
    weshirt: {
      eventId: data.eventId || '',
      revision: String(data.revision || '1'),
      kind: data.kind || 'ANNOUNCEMENT',
      taskId: data.taskId || '',
      finishAt: data.finishAt || '',
      serverConfirmed: data.serverConfirmed === 'true' ? 'true' : 'false',
    },
  }
  return { headers, payload }
}

export function buildApnsBackgroundRequest(data = {}, { bundleId, nowSec }) {
  return {
    headers: {
      'apns-push-type': 'background',
      'apns-topic': bundleId,
      'apns-priority': '5',
      'apns-expiration': String(nowSec + 600),
      'apns-collapse-id': 'laundry_widget_registered',
    },
    payload: {
      aps: { 'content-available': 1 },
      weshirt: {
        eventId: data.eventId || '',
        revision: String(data.revision || '1'),
        kind: 'TASK_REGISTERED',
        taskId: data.taskId || '',
      },
    },
  }
}

export function buildApnsLiveActivityRequest(spec = {}, { bundleId, nowSec }) {
  const event = spec.event === 'start' || spec.event === 'end' ? spec.event : 'update'
  const aps = {
    timestamp: nowSec,
    event,
    'content-state': spec.contentState || {},
  }
  if (event === 'start') {
    aps['attributes-type'] = 'LaundryActivityAttributes'
    aps.attributes = spec.attributes || {}
    if (spec.alert) aps.alert = spec.alert
  }
  if (Number.isFinite(spec.contentState?.endAtEpoch) && event !== 'end') {
    aps['stale-date'] = Math.floor(spec.contentState.endAtEpoch)
  }
  if (event === 'end') {
    aps['dismissal-date'] = Number.isFinite(spec.dismissalDate) ? Math.floor(spec.dismissalDate) : nowSec
  }
  return {
    headers: {
      'apns-push-type': 'liveactivity',
      'apns-topic': `${bundleId}.push-type.liveactivity`,
      'apns-priority': spec.priority === 5 ? '5' : '10',
      'apns-expiration': String(nowSec + 3600),
    },
    payload: { aps },
  }
}

const loadNodeBuiltin = specifier => import(specifier)

function createHttp2Pool() {
  const sessions = new Map()
  async function getSession(origin) {
    const existing = sessions.get(origin)
    if (existing && !existing.closed && !existing.destroyed) return existing
    const http2 = await loadNodeBuiltin('node:http2')
    const client = http2.connect(origin)
    const drop = () => { if (sessions.get(origin) === client) sessions.delete(origin) }
    client.on('error', drop)
    client.on('close', drop)
    client.on('goaway', () => { drop(); client.close() })
    sessions.set(origin, client)
    return client
  }
  async function send(origin, path, headers, bodyText) {
    const client = await getSession(origin)
    return new Promise((resolve, reject) => {
      let settled = false
      const done = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value) } }
      const req = client.request({ ':method': 'POST', ':path': path, 'content-type': 'application/json', ...headers })
      const timer = setTimeout(() => {
        try { req.close() } catch { /* ignore */ }
        done(reject, new Error('apns_timeout'))
      }, REQUEST_TIMEOUT_MS)
      let status = 0
      const chunks = []
      req.setEncoding('utf8')
      req.on('response', resHeaders => { status = Number(resHeaders[':status']) || 0 })
      req.on('data', chunk => { if (chunks.length < 16) chunks.push(chunk) })
      req.on('error', error => done(reject, error))
      req.on('end', () => {
        let body = null
        try { body = chunks.length ? JSON.parse(chunks.join('')) : null } catch { body = null }
        done(resolve, { status, body })
      })
      req.end(bodyText)
    })
  }
  function close() {
    for (const client of sessions.values()) { try { client.close() } catch { /* ignore */ } }
    sessions.clear()
  }
  return { send, close }
}

export function createApnsSender(env = {}, { send, now = Date.now } = {}) {
  const config = apnsConfigFromEnv(env)
  if (!config) return null
  const pool = send ? null : createHttp2Pool()
  const transportSend = send || pool.send
  let signingKeyPromise = null
  let cachedJwt = null

  function getSigningKey() {
    if (!signingKeyPromise) {
      const pem = config.privateKeyPem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '')
      const der = Uint8Array.from(atob(pem), ch => ch.charCodeAt(0))
      signingKeyPromise = crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
    }
    return signingKeyPromise
  }

  async function getProviderJwt(forceRefresh = false) {
    const at = now()
    if (!forceRefresh && cachedJwt && at - cachedJwt.issuedAt < JWT_CACHE_MS) return cachedJwt.token
    const header = b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: config.keyId })))
    const claims = b64url(enc.encode(JSON.stringify({ iss: config.teamId, iat: Math.floor(at / 1000) })))
    const signingInput = `${header}.${claims}`
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await getSigningKey(), enc.encode(signingInput))
    const token = `${signingInput}.${b64url(new Uint8Array(sig))}`
    cachedJwt = { token, issuedAt: at }
    return token
  }

  async function dispatch(token, request, environment = 'production') {
    if (!APNS_TOKEN_RE.test(token || '')) return { ok: false, gone: false, code: 'bad_token' }
    if (environment === 'sandbox' && !config.allowSandbox) return { ok: false, gone: false, code: 'sandbox_disabled' }
    const origin = environment === 'sandbox' ? APNS_SANDBOX_ORIGIN : APNS_PRODUCTION_ORIGIN
    const path = `/3/device/${token}`
    const bodyText = JSON.stringify(request.payload)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const jwt = await getProviderJwt(attempt > 0)
        const res = await transportSend(origin, path, { ...request.headers, authorization: `bearer ${jwt}` }, bodyText)
        if (res.status === 200) return { ok: true, gone: false, code: 'ok' }
        const reason = String(res.body?.reason || '')
        if (res.status === 403 && reason === 'ExpiredProviderToken' && attempt === 0) {
          cachedJwt = null
          continue
        }
        const gone = res.status === 410 || (res.status === 400 && ['BadDeviceToken', 'DeviceTokenNotForTopic'].includes(reason))
        return { ok: false, gone, code: gone ? 'unregistered' : res.status === 429 ? 'rate_limited' : 'provider_rejected' }
      } catch {
        return { ok: false, gone: false, code: 'provider_unavailable' }
      }
    }
    return { ok: false, gone: false, code: 'provider_rejected' }
  }

  return {
    bundleId: config.bundleId,
    allowSandbox: config.allowSandbox,
    sendAlertOrBackground(token, data, { environment = 'production' } = {}) {
      const nowSec = Math.floor(now() / 1000)
      const request = data?.kind === 'TASK_REGISTERED'
        ? buildApnsBackgroundRequest(data, { bundleId: config.bundleId, nowSec })
        : buildApnsAlertRequest(data, { bundleId: config.bundleId, nowSec })
      return dispatch(token, request, environment)
    },
    sendLiveActivity(token, spec, { environment = 'production' } = {}) {
      const nowSec = Math.floor(now() / 1000)
      const request = buildApnsLiveActivityRequest(spec, { bundleId: config.bundleId, nowSec })
      return dispatch(token, request, environment)
    },
    close() { pool?.close() },
  }
}
