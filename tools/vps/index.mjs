import { createHmac, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runSync } from '../../server/app.js'
import { attachAssistantSpeechServer } from '../../server/assistant-speech-relay.js'
import { attachRelayServer, createStateReader, publicOrigin as relayOrigin } from '../cloudbase-fn/weshirt-channel-gateway/index.mjs'
import { serveCloudBaseRun } from '../cloudbase-run/service.mjs'
import { createVpsDatabase, createVpsDatabaseStores, verifyVpsDatabase } from './database.mjs'
import { startVpsScheduler } from './scheduler.mjs'
import { createDemoVideo } from './demo-video.mjs'

function report(code, status = 503) {
  console.error(JSON.stringify({ service: 'weshirt-vps', code, status, eventId: 'evt_' + randomBytes(12).toString('hex') }))
}

export function loadVpsRuntime(platform) {
  const seconds = platform.WESHIRT_SYNC_INTERVAL_SECONDS ?? '60'
  if (!/^\d{1,4}$/.test(seconds) || Number(seconds) > 3600 || Number(seconds) > 0 && Number(seconds) < 30) {
    throw new Error('vps_sync_interval_invalid')
  }
  if (typeof platform.AUTH_SECRET !== 'string' || platform.AUTH_SECRET.trim().length < 16) throw new Error('auth_secret_invalid')
  let origin
  try { origin = new URL(platform.WESHIRT_PUBLIC_ORIGIN) } catch { /* Report the setting by code only. */ }
  if (!origin || origin.protocol !== 'https:' || ![origin.origin, origin.origin + '/'].includes(platform.WESHIRT_PUBLIC_ORIGIN)) {
    throw new Error('public_origin_invalid')
  }
  try { relayOrigin(origin.origin) } catch { throw new Error('public_origin_invalid') }
  const wsSecret = platform.COMMUNITY_WS_GATEWAY_SECRET || createHmac('sha256', platform.AUTH_SECRET)
    .update('weshirt-vps-channel-v1').digest('hex')
  if (wsSecret.length < 32) throw new Error('channel_secret_invalid')
  const rawMaxSessions = platform.WESHIRT_WS_MAX_SESSIONS ?? '256'
  const wsMaxSessions = Number(rawMaxSessions)
  if (!/^\d{1,4}$/.test(String(rawMaxSessions)) || wsMaxSessions < 1 || wsMaxSessions > 4096) {
    throw new Error('ws_max_sessions_invalid')
  }
  return {
    origin,
    intervalMs: Number(seconds) * 1000,
    wsMaxSessions,
    env: {
      ...platform,
      PUBLIC_BOARD_READ_URL: '',
      CLOUDBASE_BOARD_MIRROR: 'false',
      COMMUNITY_WS_GATEWAY_SECRET: wsSecret,
      COMMUNITY_WS_GATEWAY_URL: new URL('/channel', origin.href).href.replace(/^https:/, 'wss:'),
    },
  }
}

export function startVpsService({ runtime, database, storage, staticRoot, port, hostname, onError = report, syncTimeoutMs = 90_000 }) {
  const { origin, env, intervalMs, wsMaxSessions = 256 } = runtime
  let stop
  let closing
  const serviceEnv = {
    ...env,
    __VPS_IN_PROCESS__: true,
    __SYNC_DIAGNOSTICS__: () => stop?.getStats?.() || null,
  }
  const publicMedia = createDemoVideo({ origin: origin.origin, secret: env.AUTH_SECRET, file: env.WESHIRT_DEMO_VIDEO_FILE || '/var/lib/weshirt/demo/WeShirt-demo.mp4' })
  const service = serveCloudBaseRun({ env: serviceEnv, staticRoot, storage, refreshOnRequest: false, onError, publicMedia }, { hostname, port })
  // Route WebSocket upgrades cleanly between `/api/assistant/speech/stream` (Volcengine ASR relay)
  // and `/channel` (community channel relay) without either handler rejecting the other's path.
  const channelUpgradeRouter = new EventEmitter()
  const speechUpgradeRouter = new EventEmitter()
  const relay = attachRelayServer(channelUpgradeRouter, { origins: new Set([origin.origin]) }, {
    host: origin.host, paths: ['/channel'], maxSessions: wsMaxSessions,
    readState: createStateReader(origin.origin, { fetchImpl: (url, init) => service.fetch(new Request(url, init)) }),
  })
  const speechRelay = attachAssistantSpeechServer(speechUpgradeRouter, {
    store: storage.store,
    atomicStore: storage.atomicStore,
    env: serviceEnv,
    allowedOrigins: new Set([origin.origin]),
    host: origin.host,
    maxSessions: Math.min(64, wsMaxSessions),
  })
  const dispatchUpgrade = (req, socket, head) => {
    const pathname = String(req.url || '').split('?')[0]
    if (pathname === '/api/assistant/speech/stream') {
      speechUpgradeRouter.emit('upgrade', req, socket, head)
    } else {
      channelUpgradeRouter.emit('upgrade', req, socket, head)
    }
  }
  service.server.on('upgrade', dispatchUpgrade)
  const startScheduler = () => {
    if (closing || stop) return
    stop = startVpsScheduler({
      database, intervalMs, onError, timeoutMs: syncTimeoutMs + 10_000,
      sync: async signal => {
        const result = await runSync(serviceEnv, storage.store, {
          mobileAtomicStore: storage.atomicStore,
          timeoutMs: syncTimeoutMs,
          signal,
        })
        if (result.error) onError('scheduled_sync_upstream_failed')
      },
    })
  }
  if (service.server.listening) startScheduler()
  else service.server.once('listening', startScheduler)
  return {
    server: service.server,
    close() {
      service.server.removeListener('upgrade', dispatchUpgrade)
      closing ??= Promise.allSettled([stop?.(), speechRelay.close(), relay.close(), service.close()]).then(async results => {
        await service.drain()
        await database.end()
        if (results.some(result => result.status === 'rejected')) throw new Error('vps_shutdown_failed')
      })
      return closing
    },
  }
}

async function main() {
  let database
  try {
    const runtime = loadVpsRuntime(process.env)
    const port = Number(process.env.PORT || 9000)
    const hostname = process.env.WESHIRT_LISTEN_HOST ?? '0.0.0.0'
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port_invalid')
    if (!isIP(hostname)) throw new Error('listen_host_invalid')
    database = createVpsDatabase(process.env.DATABASE_URL, { onError: report })
    const storage = createVpsDatabaseStores(database)
    await verifyVpsDatabase(database, storage)
    const service = startVpsService({ runtime, database, storage, staticRoot: resolve('dist'), port, hostname })
    let stopping = false
    function shutdown() {
      if (stopping) return
      stopping = true
      const deadline = setTimeout(() => { report('shutdown_timeout'); process.exit(1) }, 25_000)
      deadline.unref()
      void service.close().catch(() => { report('shutdown_failed'); process.exitCode = 1 }).finally(() => clearTimeout(deadline))
    }
    service.server.once('error', () => { report('listen_failed'); process.exitCode = 1; shutdown() })
    service.server.once('listening', () => console.log('[weshirt-vps] listening on port ' + port))
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  } catch (error) {
    const startupCodes = ['vps_sync_interval_invalid', 'auth_secret_invalid', 'public_origin_invalid', 'channel_secret_invalid',
      'ws_max_sessions_invalid', 'port_invalid', 'listen_host_invalid', 'database_url_invalid', 'database_role_invalid', 'database_migrations_missing']
    report(startupCodes.includes(error?.message) ? error.message : 'startup_failed')
    await database?.end()
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
