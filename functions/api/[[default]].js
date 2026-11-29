// Keep the catch-all under /api so Pages still serves the frontend and assets.
import { createApp } from '../../server/app.js'
import { createRemoteSiteStore } from '../../packages/core/site-store.js'
import { readStreamBytes } from '../../packages/core/stream-bytes.js'

const BOARD_MAX_AGE_MS = 75_000
const BOARD_READ_TIMEOUT_MS = 900
const BOARD_MAX_BYTES = 2 * 1024 * 1024
const CLOUD_GATEWAY_HOSTNAME = /^(?:[a-z0-9-]+\.[a-z0-9-]+\.app|[a-z0-9-]+\.service)\.tcloudbase\.com$/

function boardReadTarget(request, env) {
  if (!env.CLOUDBASE_BOARD_READ_URL || !/^[a-zA-Z0-9_-]{32,128}$/.test(env.CLOUDBASE_BOARD_READ_SECRET || '')) return null
  if (request.method !== 'GET' || ['authorization', 'x-admin-token', 'cookie'].some(name => Boolean(request.headers.get(name)))) return null
  if (env.CLOUDBASE_BOARD_READ_TEST_TOKEN && request.headers.get('x-weshirt-board-test') !== env.CLOUDBASE_BOARD_READ_TEST_TOKEN) return null
  const url = new URL(request.url)
  if (url.pathname !== '/api/machines') return null
  const dorm = /^\?dorm=([a-z][a-z0-9_-]{0,31})$/.exec(url.search)?.[1]
  if (!dorm) return null

  let target
  try { target = new URL(env.CLOUDBASE_BOARD_READ_URL) } catch { return null }
  if (target.protocol !== 'https:' || !CLOUD_GATEWAY_HOSTNAME.test(target.hostname) || target.port ||
      target.username || target.password || /[?#]/.test(target.href) || target.pathname === '/') return null
  return { url: target.href + '?route=machines&dorm=' + dorm, dorm }
}

function isFreshBoard({ board, freshness }, dorm, now) {
  if (board?.dormBuilding !== dorm || !Array.isArray(board.floors) ||
      !board.floors.every(floor => Array.isArray(floor?.machines) && floor.machines.every(machine => machine?.dormBuilding === dorm)) ||
      board.floors.reduce((count, floor) => count + floor.machines.length, 0) !== board.total ||
      freshness?.stale !== false || freshness.syncFailed !== false || freshness.updatedAt !== board.updatedAt ||
      typeof freshness.updatedAt !== 'string' || typeof freshness.serverNow !== 'string' ||
      !Number.isInteger(freshness.ageSeconds) || freshness.ageSeconds < 0 || freshness.ageSeconds > BOARD_MAX_AGE_MS / 1000) return false
  const observed = Date.parse(freshness.updatedAt)
  const server = Date.parse(freshness.serverNow)
  return server >= observed && server <= now + 5_000 &&
    server - observed <= BOARD_MAX_AGE_MS && now - observed <= BOARD_MAX_AGE_MS
}

async function readCloudBoard(request, env, fetchImpl) {
  let timer
  try {
    const input = boardReadTarget(request, env)
    if (!input) return null
    const controller = new AbortController()
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(null)
      }, BOARD_READ_TIMEOUT_MS)
    })
    const read = async () => {
      const upstream = await fetchImpl(input.url, {
        method: 'GET', redirect: 'error', signal: controller.signal,
        headers: { Authorization: 'Bearer ' + env.CLOUDBASE_BOARD_READ_SECRET },
      })
      const eventId = upstream.headers.get('X-Event-ID') || ''
      if (controller.signal.aborted || upstream.status !== 200 || !/^evt_[a-f0-9]{24}$/.test(eventId) ||
          !/^application\/json(?:\s*;|$)/i.test(upstream.headers.get('Content-Type') || '')) {
        upstream.body?.cancel().catch(() => {})
        return null
      }
      const bytes = await readStreamBytes(upstream.body, BOARD_MAX_BYTES)
      if (!bytes) return null
      const data = JSON.parse(new TextDecoder().decode(bytes))
      if (!data || !isFreshBoard(data, input.dorm, Date.now())) return null
      return new Response(bytes.buffer, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'Access-Control-Allow-Origin': request.headers.get('origin') || '*',
          'Access-Control-Expose-Headers': 'X-Event-ID, X-WeShirt-Board-Source',
          'Vary': 'Origin, Authorization, X-Admin-Token, Cookie',
          'X-Event-ID': eventId,
          'X-WeShirt-Board-Source': 'cloudbase',
        },
      })
    }
    return await Promise.race([read(), deadline])
  } catch { return null }
  finally { if (timer !== undefined) clearTimeout(timer) }
}

function unavailable(request) {
  const eventId = 'evt_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24)
  const error = { code: 'site_store_unavailable', message: '站点存储暂不可用，请稍后重试', eventId, status: 503 }
  return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error }), {
    status: 503,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '5',
      'X-Event-ID': eventId,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'X-Event-ID, Retry-After',
    },
  })
}

export function createPagesHandler({ fetch: fetchImpl = globalThis.fetch } = {}) {
  let app
  return async function onRequest(context) {
    const env = { ...context.env, ...(typeof process !== 'undefined' ? process.env : {}) }
    if (!app) {
      const store = createRemoteSiteStore({ url: env.SITE_STORE_URL, secret: env.SITE_STORE_SECRET, fetch: fetchImpl })
      if (!store) return unavailable(context.request)
      app = createApp({ store, env: { ...env, __STORE_INFO__: { kind: 'cloudbase-postgres', name: null } } })
    }
    if (env.CLOUDBASE_BOARD_READ_URL && context.request.method === 'GET') {
      const board = await readCloudBoard(context.request, env, fetchImpl)
      if (board) return board
    }
    // Preserve the Pages lifetime of the background sync and notification work.
    const executionCtx = typeof context.waitUntil === 'function'
      ? { waitUntil: task => context.waitUntil(task) }
      : undefined
    return app.fetch(context.request, undefined, executionCtx)
  }
}

export const onRequest = createPagesHandler()
