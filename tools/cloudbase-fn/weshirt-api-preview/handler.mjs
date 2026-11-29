import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createApp } from '../../../server/app.js'
import { createCloudBasePostgresAtomicStore } from '../../../packages/core/mobile-store-postgres.js'
import { createCloudBasePostgresSiteStore } from '../../../packages/core/site-store.js'

const routes = new Map([
  ['health', '/api/health'],
  ['site', '/api/site'],
  ['machines', '/api/machines'],
  ['channels', '/api/messages/channels'],
  ['messages', '/api/messages'],
])
const readProcedures = new Set([
  'weshirt_site_store_get',
  'weshirt_site_store_get_many',
  'weshirt_site_store_list_keys',
  'weshirt_site_store_read_chunk',
  'weshirt_mobile_atomic_get',
])

export function readOnlyDatabase(rdb) {
  return {
    rpc(name, args) {
      if (!readProcedures.has(name)) throw new Error('preview_write_blocked')
      return rdb.rpc(name, args)
    },
  }
}

function safeReply(statusCode, eventId, body, headers = {}) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Event-ID': eventId,
      ...headers,
    },
    body,
  }
}

function parseQuery(event) {
  const raw = event.rawQueryString ?? event.queryString
  if (typeof raw === 'string') return raw.length <= 256 ? new URLSearchParams(raw) : null
  const groups = event.multiValueQueryStringParameters ?? event.queryStringParameters ?? event.queryString ?? {}
  if (typeof groups !== 'object' || Array.isArray(groups)) return null
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(groups)) {
    const values = Array.isArray(value) ? value : [value]
    for (const candidate of values) {
      if (typeof candidate !== 'string' || candidate.length > 32 || key.length > 7) return null
      query.append(key, candidate)
    }
  }
  return query
}

function parseRoute(event) {
  const query = parseQuery(event)
  if (!query || query.getAll('route').length !== 1) return null
  const route = query.get('route')
  if (!routes.has(route)) return null
  query.delete('route')
  if (route === 'messages') {
    for (const [key, value] of query) {
      if (!['limit', 'page'].includes(key) || query.getAll(key).length !== 1 || !/^[1-9]\d{0,2}$/.test(value)) return null
    }
    query.set('channel', 'public')
  } else if (route === 'machines') {
    if ([...query].length !== 1 || !/^[a-z][a-z0-9_-]{0,31}$/.test(query.get('dorm') || '')) return null
  } else if ([...query].length) return null
  return { route, query }
}

function hasSecret(event, expected) {
  const values = Object.entries(event.headers ?? {}).filter(([key]) => key.toLowerCase() === 'authorization')
  if (values.length !== 1 || typeof values[0][1] !== 'string') return false
  const actual = Buffer.from(values[0][1])
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function createApiPreviewHandler({ rdb, env = {} } = {}) {
  const secret = env.WESHIRT_PREVIEW_SECRET
  const configured = typeof rdb?.rpc === 'function' && typeof secret === 'string' && /^[a-zA-Z0-9_-]{32,128}$/.test(secret)
  const publicOrigin = publicBoardOrigin(env.WESHIRT_PUBLIC_BOARD_ORIGIN)
  const expected = Buffer.from('Bearer ' + (configured ? secret : ''))
  let app
  return async (event = {}) => {
    const eventId = 'evt_' + randomBytes(12).toString('hex')
    const method = event.httpMethod ?? event.requestContext?.http?.method
    const origin = Object.entries(event.headers ?? {}).find(([key]) => key.toLowerCase() === 'origin')?.[1]
    const cors = publicOrigin ? { Vary: 'Origin', ...(origin === publicOrigin ? {
      'Access-Control-Allow-Origin': publicOrigin, 'Access-Control-Expose-Headers': 'X-Event-ID, Server-Timing',
    } : {}) } : {}
    const error = (status, code) => safeReply(status, eventId, method === 'HEAD' ? '' : JSON.stringify({ error: { status, code, eventId } }), cors)
    if (!configured) return error(503, 'preview_unavailable')
    if (origin && publicOrigin && origin !== publicOrigin) return error(403, 'origin_not_allowed')
    if (!['GET', 'HEAD'].includes(method)) return error(405, 'method_not_allowed')
    const input = parseRoute(event)
    if ((env.WESHIRT_BOARD_ONLY === 'true' || publicOrigin) && input?.route !== 'machines') return error(404, 'not_found')
    if (env.WESHIRT_PREVIEW_PUBLIC_HEALTH === 'true' && input?.route === 'health') {
      return safeReply(200, eventId, method === 'HEAD' ? '' : '{"ok":true}')
    }
    if (!publicOrigin && !hasSecret(event, expected)) return error(401, 'unauthorized')
    if (!input) return error(404, 'not_found')
    try {
      if (!app) {
        const database = readOnlyDatabase(rdb)
        app = createApp({
          store: createCloudBasePostgresSiteStore(database),
          env: { BUILDING_ID: env.BUILDING_ID, HAIER_MODE: env.HAIER_MODE },
          mobile: { atomicStore: createCloudBasePostgresAtomicStore(database) },
          readOnly: true,
        })
      }
      const started = performance.now()
      const url = new URL(routes.get(input.route), 'https://preview.invalid')
      url.search = input.query
      // This is always an anonymous application request. The preview secret,
      // client credentials and arbitrary headers never reach Hono.
      const response = await app.fetch(new Request(url, { method }), undefined, { waitUntil() {} })
      const body = method === 'HEAD' ? '' : await response.text()
      return safeReply(response.status, response.headers.get('X-Event-ID') || eventId, body, {
        ...cors,
        'Server-Timing': 'application;dur=' + (performance.now() - started).toFixed(1),
      })
    } catch {
      return error(503, 'preview_unavailable')
    }
  }
}

function publicBoardOrigin(value) {
  if (typeof value !== 'string' || !value) return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && value === url.origin ? url.origin : ''
  } catch { return '' }
}
