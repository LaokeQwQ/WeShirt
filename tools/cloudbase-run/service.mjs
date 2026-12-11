import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApp } from '../../server/app.js'
import { cloudBaseStorage } from './storage.mjs'

function publicOrigin(value) {
  let url
  try { url = new URL(value) } catch { /* Use the same validation error for all invalid values. */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (value !== url.origin && value !== url.origin + '/')) {
    throw new Error('WESHIRT_PUBLIC_ORIGIN must be an HTTPS origin')
  }
  return url
}

function acceptedHosts(origin, configured = '') {
  const hosts = new Set([origin.host])
  for (const host of configured.split(',').map(value => value.trim().toLowerCase()).filter(Boolean)) {
    if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*(?::\d{1,5})?$/.test(host)) throw new Error('WESHIRT_PROXY_HOSTS must list exact hosts')
    hosts.add(host)
  }
  return hosts
}

function safeReply(method, status, code, extra = {}) {
  const eventId = 'evt_' + randomBytes(12).toString('hex')
  const payload = code ? { error: { code, status, eventId } } : { ok: true }
  return new Response(method === 'HEAD' ? null : JSON.stringify(payload), {
    status,
    headers: { ...extra, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Event-ID': eventId },
  })
}

const isRead = method => method === 'GET' || method === 'HEAD'
const isApi = pathname => pathname === '/api' || pathname.startsWith('/api/')
const otaManifest = '/updates/android/latest.json'
const iosManifest = '/updates/ios/latest.json'
const otaApk = /^\/updates\/android\/[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/
const otaIpa = /^\/updates\/ios\/[A-Za-z0-9][A-Za-z0-9._-]*\.ipa$/
const hashedAsset = /^\/assets\/[^/]+-[A-Za-z0-9_-]{6,}\.[a-zA-Z0-9]+$/

function appleAppSiteAssociation(env) {
  const teamId = typeof env.APNS_TEAM_ID === 'string' ? env.APNS_TEAM_ID.trim() : ''
  const bundleId = typeof env.APNS_BUNDLE_ID === 'string' && env.APNS_BUNDLE_ID.trim() ? env.APNS_BUNDLE_ID.trim() : 'com.laoke.weshirt'
  if (!/^[A-Z0-9]{10}$/.test(teamId) || !/^[A-Za-z0-9.-]{3,128}$/.test(bundleId)) return null
  return JSON.stringify({
    applinks: {
      details: [
        {
          appIDs: [`${teamId}.${bundleId}`],
          components: [
            { '/': '/auth/ios-callback*', comment: '钉钉 iOS 统一授权 Universal Link 回调' },
            { '/': '/invite/*', comment: '好友二维码与看板分享链接' },
            { '/': '/', '#': '/social*', comment: '兼容现有 Web 与 Android 好友邀请哈希链接' },
            { '/': '/', '#': '/assistant*', comment: '承接旧技能分享链接并提示已停用' },
          ],
        },
      ],
    },
  })
}

const iosCallbackFallbackHtml = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WeShirt iOS 登录回调</title><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:420px;margin:48px auto;padding:0 20px;color:#1c1c1e;line-height:1.6}h1{font-size:20px;margin-bottom:12px}p{color:#555;font-size:15px}</style></head><body><h1>请返回 WeShirt 完成登录</h1><p>此链接用于已安装 WeShirt 的 iPhone 自动唤起应用。若停留在浏览器中，请切换回 WeShirt 重新发起钉钉登录。</p></body></html>'

function iosCallbackRedirectUrl(searchParams) {
  const state = searchParams.get('state') || ''
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(state)) return null
  const authCode = searchParams.get('authCode') || searchParams.get('code') || ''
  if (authCode) {
    if (authCode.length > 2048 || /[\u0000-\u0020\u007f]/.test(authCode)) return null
    return `weshirt://auth/callback?authCode=${encodeURIComponent(authCode)}&state=${encodeURIComponent(state)}`
  }
  const error = searchParams.get('error') || ''
  if (error && /^[A-Za-z0-9_.-]{1,64}$/.test(error)) {
    return `weshirt://auth/callback?error=${encodeURIComponent(error)}&state=${encodeURIComponent(state)}`
  }
  return null
}

function iosCallbackRedirectHtml(target) {
  const safeHref = target.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>正在返回 WeShirt</title><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:420px;margin:48px auto;padding:0 20px;color:#1c1c1e;line-height:1.6}a{display:inline-block;margin-top:16px;padding:10px 18px;border-radius:10px;background:#164fc4;color:#fff;text-decoration:none;font-weight:600}</style></head><body><h1>正在返回 WeShirt 完成登录</h1><p>如果没有自动跳转，请点击下方按钮返回应用。</p><a href="${safeHref}">返回 WeShirt</a></body></html>`
}

function staticApp(staticRoot) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    await next()
    if (c.res.status >= 400) return
    const path = c.req.path
    const revalidate = path === '/' || path === '/index.html' || path === '/sw.js' || path === '/manifest.json' || path.startsWith('/download/')
    c.header('Cache-Control', path === otaManifest || path === iosManifest ? 'no-store'
      : revalidate ? 'no-cache'
        : otaApk.test(path) || otaIpa.test(path) ? 'public, max-age=86400, immutable'
          : hashedAsset.test(path) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600')
    if (otaApk.test(path)) c.header('Content-Type', 'application/vnd.android.package-archive')
    if (otaIpa.test(path)) {
      c.header('Content-Type', 'application/octet-stream')
      c.header('Content-Disposition', 'attachment')
    }
    c.header('X-Content-Type-Options', 'nosniff')
  })
  app.use('*', serveStatic({ root: staticRoot }))
  app.notFound(c => safeReply(c.req.method, 404, 'not_found'))
  return app
}

const stagedApiPaths = new Set([
  '/api/health', '/api/site', '/api/machines', '/api/queue', '/api/messages/channels', '/api/messages', '/api/dingtalk/oauth-callback',
])

function stagingQuery(path, query) {
  if (path === '/api/machines' || path === '/api/queue') {
    return query.size === 1 && /^[a-z][a-z0-9_-]{0,31}$/.test(query.get('dorm') ?? '')
  }
  if (query.size === 0) return true
  if (path !== '/api/messages') return false
  for (const [key, value] of query) {
    if (query.getAll(key).length !== 1) return false
    if (key === 'channel' && value === 'public') continue
    if (!['page', 'limit'].includes(key) || !/^[1-9]\d{0,2}$/.test(value)) return false
  }
  return true
}

function matchesStagingSecret(request, expected) {
  const value = request.headers.get('authorization')
  if (!value || !value.startsWith('Bearer ') || value.length !== expected.length) return false
  const provided = Buffer.from(value)
  return provided.length === expected.length && timingSafeEqual(expected, provided)
}

function smokeStream(signal, nextChunk) {
  const encoder = new TextEncoder()
  let connected = false
  const body = new ReadableStream({
    async pull(controller) {
      if (!connected) {
        connected = true
        controller.enqueue(encoder.encode(': connected\n\n'))
        return
      }
      await nextChunk(signal)
      controller.enqueue(encoder.encode('event: done\ndata: {"ok":true}\n\n'))
      controller.close()
    },
  })
  return new Response(body, { headers: {
    'Cache-Control': 'private, no-store, no-transform',
    'Content-Type': 'text/event-stream; charset=utf-8',
    'X-Accel-Buffering': 'no',
    'X-Event-ID': 'evt_' + randomBytes(12).toString('hex'),
  } })
}

function createBackgroundWork(onError) {
  const running = new Set()
  const waitUntil = task => {
    const job = Promise.resolve(task)
    if (running.has(job)) return
    running.add(job)
    void job.catch(() => onError('background_task_failed')).finally(() => running.delete(job))
  }
  // Tasks may enqueue more tasks as they settle. Keep draining until idle.
  async function drain() {
    while (running.size) await Promise.allSettled([...running])
  }
  return { waitUntil, drain }
}

export function createCloudBaseRun({
  env = {}, rdb, staticRoot, storageFetch, nextSmokeChunk = signal => delay(200, undefined, { signal }),
  storage, refreshOnRequest = true,
  onError = category => console.warn('[weshirt-run]', category),
} = {}) {
  const origin = publicOrigin(env.WESHIRT_PUBLIC_ORIGIN)
  const hosts = acceptedHosts(origin, env.WESHIRT_PROXY_HOSTS)
  const staging = Object.hasOwn(env, 'WESHIRT_STAGING_SECRET') && env.WESHIRT_STAGING_SECRET !== undefined
  if (staging && !/^[A-Za-z0-9_-]{32,128}$/.test(env.WESHIRT_STAGING_SECRET || '')) throw new Error('WESHIRT_STAGING_SECRET is invalid')
  if (!staging && (typeof env.AUTH_SECRET !== 'string' || env.AUTH_SECRET.trim().length < 16)) throw new Error('AUTH_SECRET is missing or too short')
  if (!staticRoot || !existsSync(join(staticRoot, 'index.html'))) throw new Error('Frontend output is required')
  if (staging && storage) throw new Error('Staging requires CloudBase read-only storage')
  const { store, atomicStore } = storage ?? cloudBaseStorage({ env, rdb, staging, fetch: storageFetch })
  const stagingSecret = staging ? Buffer.from('Bearer ' + env.WESHIRT_STAGING_SECRET) : null
  const { waitUntil, drain } = createBackgroundWork(onError)
  const app = createApp({
    store,
    mobile: { atomicStore },
    env: {
      ...(staging ? { BUILDING_ID: env.BUILDING_ID, HAIER_MODE: env.HAIER_MODE } : env),
      ASSISTANT_RESOLVE_HOST: hostname => lookup(hostname, { all: true }),
      __STORE_INFO__: { kind: storage?.kind || 'cloudbase-postgres', name: null },
    },
    readOnly: staging,
    refreshOnRequest,
  })
  const assets = staticApp(staticRoot)
  const execution = { waitUntil }
  async function fetch(request) {
    const { method } = request
    const incoming = new URL(request.url)
    const { pathname, search } = incoming
    if (pathname === '/healthz' && !search && isRead(method)) return safeReply(method, 200)
    const host = request.headers.get('host')
    if (!hosts.has(incoming.host.toLowerCase()) || host && !hosts.has(host.toLowerCase())) return safeReply(method, 421, 'invalid_host')

    if (staging && !matchesStagingSecret(request, stagingSecret)) return safeReply(method, 401, 'unauthorized')
    if (pathname === '/__staging/sse') {
      if (!staging || search) return safeReply(method, 404, 'not_found')
      return method === 'GET' ? smokeStream(request.signal, nextSmokeChunk) : safeReply(method, 405, 'method_not_allowed')
    }
    if (pathname === '/.well-known/apple-app-site-association') {
      if (!isRead(method)) return safeReply(method, 405, 'method_not_allowed')
      const body = appleAppSiteAssociation(env)
      if (!body) return safeReply(method, 404, 'not_found')
      return new Response(method === 'HEAD' ? null : body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }
    if (pathname === '/auth/ios-callback' || pathname.startsWith('/auth/ios-callback/')) {
      if (!isRead(method)) return safeReply(method, 405, 'method_not_allowed')
      const redirectTarget = iosCallbackRedirectUrl(incoming.searchParams)
      if (redirectTarget) {
        return new Response(method === 'HEAD' ? null : iosCallbackRedirectHtml(redirectTarget), {
          status: 302,
          headers: {
            Location: redirectTarget,
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
          },
        })
      }
      return new Response(method === 'HEAD' ? null : iosCallbackFallbackHtml, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    const headers = new Headers()
    if (staging) {
      if (!isRead(method)) return safeReply(method, 405, 'method_not_allowed')
      if (isApi(pathname) && (!stagedApiPaths.has(pathname) || search.length > 256 || !stagingQuery(pathname, incoming.searchParams))) {
        return safeReply(method, 404, 'not_found')
      }
      if (pathname === '/api/messages') incoming.searchParams.set('channel', 'public')
      for (const name of ['purpose', 'sec-purpose']) {
        const value = request.headers.get(name)
        if (value) headers.set(name, value)
      }
    } else {
      // CloudBase terminates TLS before Node. Only deployment configuration may
      // decide the origin and host used by OAuth and callbacks.
      for (const [name, value] of request.headers) {
        if (!['host', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'true-client-ip'].includes(name) &&
          !/^x-(?:original-)?forwarded-/.test(name)) headers.append(name, value)
      }
      headers.set('host', origin.host)
    }
    const url = new URL(origin)
    url.pathname = pathname
    url.search = incoming.search
    const normalized = new Request(url, {
      method, headers, signal: request.signal,
      ...(request.body === null ? {} : { body: request.body, duplex: 'half' }),
    })
    if (isApi(pathname)) return app.fetch(normalized, undefined, execution)
    if (!staging) return assets.fetch(normalized)
    return assets.fetch(normalized).then(response => {
      const privateHeaders = new Headers(response.headers)
      privateHeaders.set('Cache-Control', 'private, no-store')
      return new Response(response.body, { status: response.status, headers: privateHeaders })
    })
  }
  return { fetch, drain }
}

export function serveCloudBaseRun(options, { port = 9000, hostname = '0.0.0.0' } = {}) {
  const { fetch, drain } = createCloudBaseRun(options)
  const server = serve({ fetch, port, hostname, overrideGlobalObjects: false })
  return {
    server,
    fetch,
    drain,
    async close() {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await drain()
    },
  }
}
