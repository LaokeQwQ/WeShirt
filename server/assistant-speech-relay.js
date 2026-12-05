import { WebSocketServer } from 'ws'
import { verifyRequestUser } from '../packages/core/auth.js'
import { createMobileAuth } from '../packages/core/mobile-auth.js'
import { getUserPermissions } from '../packages/core/permissions.js'
import { computePcm16Rms, createVolcengineAsrSession } from '../packages/core/volcengine-asr.js'
import { assistantRefusalGuard } from './assistant-refusal.js'
import { volcengineSpeechAvailable } from './assistant-speech.js'
import { getSiteConfig } from './site.js'

const SPEECH_STREAM_PATH = '/api/assistant/speech/stream'
const SPEECH_MAX_FRAME_BYTES = 64 * 1024
const SPEECH_INITIAL_NO_SPEECH_MS = 15_000
const SPEECH_MAX_DURATION_MS = 60_000
const SPEECH_FINAL_FLUSH_MS = 2_500
const SPEECH_VOICE_RMS_THRESHOLD = 0.015

function rejectUpgrade(socket, status, text) {
  try {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`)
  } catch {
    try { socket.destroy() } catch { /* ignore */ }
  }
}

async function authorizeSpeechUpgrade(req, { store, atomicStore, env, mobileAuth, refusals }) {
  const authHeader = typeof req.headers?.authorization === 'string' ? req.headers.authorization : ''
  if (!authHeader) return { ok: false, status: 401, reason: 'Unauthorized' }
  const ctx = {
    req: {
      header(name) {
        const key = String(name || '').toLowerCase()
        const raw = req.headers?.[key]
        return Array.isArray(raw) ? raw[0] : raw
      },
    },
    get(key) {
      if (key === 'mobileAuthService') return mobileAuth
      return undefined
    },
    set() {},
  }
  const uid = await verifyRequestUser(ctx, env.AUTH_SECRET).catch(() => null)
  if (!uid) return { ok: false, status: 401, reason: 'Unauthorized' }

  const user = await store.get(`user:${uid}`, null)
  if (!user || user.disabled || user.blocked) {
    return { ok: false, status: 401, reason: 'Unauthorized' }
  }

  const catalog = (await getSiteConfig(store)).buildings
  const { permissions } = await getUserPermissions(store, { ...user, id: uid }, catalog)
  if (!permissions?.assistant?.view) {
    return { ok: false, status: 403, reason: 'Forbidden' }
  }

  const blockedUntil = await refusals.blockedUntil(uid).catch(() => -1)
  if (blockedUntil === -1) return { ok: false, status: 503, reason: 'Service Unavailable' }
  if (blockedUntil > 0) return { ok: false, status: 403, reason: 'Forbidden' }

  return { ok: true, uid }
}

/**
 * Attaches the authenticated real-time Volcengine Doubao streaming ASR WebSocket relay
 * at `/api/assistant/speech/stream` on a Node HTTP server or upgrade EventEmitter.
 */
export function attachAssistantSpeechServer(server, {
  store,
  atomicStore,
  env = {},
  allowedOrigins,
  host,
  maxSessions = 32,
  initialNoSpeechMs = SPEECH_INITIAL_NO_SPEECH_MS,
  maxDurationMs = SPEECH_MAX_DURATION_MS,
  finalFlushMs = SPEECH_FINAL_FLUSH_MS,
  wsFactory,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const sessionLimit = Number.isInteger(maxSessions) && maxSessions > 0 ? maxSessions : 32
  const sessions = new Set()
  const mobileAuth = createMobileAuth({ store, env, atomicStore })
  const refusals = assistantRefusalGuard(store, atomicStore)
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: SPEECH_MAX_FRAME_BYTES,
    perMessageDeflate: false,
  })

  function attachClientSession(ws, uid) {
    let closed = false
    let stopping = false
    let speechDetected = false
    let lastText = ''
    let initialTimer = null
    let maxTimer = null
    let flushTimer = null
    let upstream = null

    const sendJson = payload => {
      if (closed || ws.readyState !== 1) return false
      try {
        ws.send(JSON.stringify(payload))
        return true
      } catch {
        return false
      }
    }

    const cleanup = () => {
      if (closed) return
      closed = true
      clearTimer(initialTimer)
      clearTimer(maxTimer)
      clearTimer(flushTimer)
      initialTimer = null
      maxTimer = null
      flushTimer = null
      upstream?.close()
      upstream = null
    }

    const finishWithDone = (reason = 'completed') => {
      if (closed) return
      sendJson({ type: 'done', text: lastText, reason })
      cleanup()
      try { ws.close(1000, reason) } catch { ws.terminate?.() }
    }

    const failSession = (code, message, closeCode = 1011) => {
      if (closed) return
      sendJson({ type: 'error', code, message })
      cleanup()
      try { ws.close(closeCode, code) } catch { ws.terminate?.() }
    }

    const triggerStop = (reason = 'client_stop') => {
      if (closed || stopping) return
      stopping = true
      clearTimer(initialTimer)
      clearTimer(maxTimer)
      upstream?.finish()
      flushTimer = setTimer(() => {
        finishWithDone(reason)
      }, finalFlushMs)
    }

    const markSpeechActivity = () => {
      if (speechDetected) return
      speechDetected = true
      clearTimer(initialTimer)
      initialTimer = null
    }

    try {
      upstream = createVolcengineAsrSession({
        env,
        uid,
        wsFactory,
        onReady() {
          sendJson({ type: 'ready' })
        },
        onResult(frame) {
          if (closed) return
          const text = typeof frame.text === 'string' ? Array.from(frame.text.trim()).slice(0, 1800).join('') : ''
          if (text) {
            markSpeechActivity()
            lastText = text
            sendJson({
              type: frame.definite || frame.isLast ? 'final' : 'partial',
              text,
              definite: Boolean(frame.definite || frame.isLast),
            })
          }
          if (frame.isLast) {
            finishWithDone('upstream_final')
          }
        },
        onError(error) {
          if (stopping && lastText) {
            finishWithDone('stopped_with_text')
            return
          }
          failSession(error?.code || 'speech_upstream_error', error?.message || '实时语音识别服务暂时不可用，请重试', 1011)
        },
        onClose() {
          if (closed) return
          if (stopping) {
            finishWithDone('upstream_closed')
          } else {
            failSession('upstream_closed', '实时语音识别连接已中断，请重试', 1011)
          }
        },
      })
    } catch (error) {
      failSession(error?.code || 'speech_not_configured', error?.message || '实时语音识别服务尚未配置', 1011)
      return { close: cleanup }
    }

    initialTimer = setTimer(() => {
      if (!speechDetected && !closed) {
        triggerStop('initial_no_speech_timeout')
      }
    }, initialNoSpeechMs)

    maxTimer = setTimer(() => {
      if (!closed) {
        triggerStop('max_duration_timeout')
      }
    }, maxDurationMs)

    ws.on('message', (data, isBinary) => {
      if (closed || stopping) return
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
        if (buf.length > 0) {
          if (!speechDetected && computePcm16Rms(buf) >= SPEECH_VOICE_RMS_THRESHOLD) {
            markSpeechActivity()
          }
          upstream?.sendAudio(buf)
        }
        return
      }
      let msg
      try {
        msg = JSON.parse(data.toString('utf8'))
      } catch {
        failSession('invalid_frame', '语音控制消息格式无效', 1008)
        return
      }
      if (msg?.type === 'stop') {
        triggerStop('client_stop')
      } else if (msg?.type === 'ping') {
        sendJson({ type: 'pong' })
      }
    })

    ws.on('close', cleanup)
    ws.on('error', cleanup)

    return {
      close() {
        if (closed) return
        cleanup()
        try { ws.close(1001, 'server_stopping') } catch { ws.terminate?.() }
      },
    }
  }

  const upgrade = (req, socket, head) => {
    const pathname = String(req.url || '').split('?')[0]
    if (pathname !== SPEECH_STREAM_PATH) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    if (host && req.headers?.host?.toLowerCase() !== host.toLowerCase()) {
      rejectUpgrade(socket, 421, 'Misdirected Request')
      return
    }
    const originHeader = req.headers?.origin
    if (originHeader && allowedOrigins && !allowedOrigins.has(originHeader)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    if (!volcengineSpeechAvailable(env) || sessions.size >= sessionLimit) {
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return
    }

    void authorizeSpeechUpgrade(req, { store, atomicStore, env, mobileAuth, refusals })
      .then(auth => {
        if (socket.destroyed) return
        if (!auth.ok) {
          rejectUpgrade(socket, auth.status, auth.reason)
          return
        }
        if (sessions.size >= sessionLimit) {
          rejectUpgrade(socket, 503, 'Service Unavailable')
          return
        }
        wss.handleUpgrade(req, socket, head, ws => {
          const session = attachClientSession(ws, auth.uid)
          sessions.add(session)
          ws.on('close', () => sessions.delete(session))
        })
      })
      .catch(() => {
        if (!socket.destroyed) rejectUpgrade(socket, 503, 'Service Unavailable')
      })
  }

  server.on('upgrade', upgrade)

  let closing
  return {
    close() {
      if (closing) return closing
      server.removeListener('upgrade', upgrade)
      for (const session of sessions) session.close()
      const deadline = setTimeout(() => {
        for (const client of wss.clients) client.terminate()
      }, 1500)
      deadline.unref()
      closing = new Promise(resolve => wss.close(resolve)).finally(() => clearTimeout(deadline))
      return closing
    },
  }
}
