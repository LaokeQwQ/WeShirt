import { WebSocketServer } from 'ws'
import { verifyRequestUser } from '../packages/core/auth.js'
import { AssistantError } from '../packages/core/assistant-stream.js'
import { createMobileAuth } from '../packages/core/mobile-auth.js'
import { getUserPermissions } from '../packages/core/permissions.js'
import { readStreamBytes } from '../packages/core/stream-bytes.js'
import { computePcm16Rms, createVolcengineAsrSession, volcengineAsrConfig } from '../packages/core/volcengine-asr.js'
import { assistantRefusalGuard } from './assistant-refusal.js'
import { getSiteConfig } from './site.js'

const ASR_ENDPOINT = 'https://api.deepseek.com/v1/tools/asr'
const MAX_WAV_BYTES = 44 + 30 * 16_000 * 2
const SPEECH_STREAM_PATH = '/api/assistant/speech/stream'
const SPEECH_MAX_FRAME_BYTES = 64 * 1024
const SPEECH_INITIAL_NO_SPEECH_MS = 15_000
const SPEECH_MAX_DURATION_MS = 60_000
const SPEECH_FINAL_FLUSH_MS = 2_500
const SPEECH_VOICE_RMS_THRESHOLD = 0.015
const encoder = new TextEncoder()

export function volcengineSpeechAvailable(env = {}) {
  return volcengineAsrConfig(env).configured
}

export function deepSeekSpeechKey(config, env) {
  if (!config.enabled) return ''
  const dedicated = String(env.DEEPSEEK_ASR_API_KEY || env.DEEPSEEK_API_KEY || '').trim()
  if (dedicated) return dedicated
  // Only reuse a chat key already intended for the official DeepSeek origin.
  try { return new URL(config.endpoint).origin === new URL(ASR_ENDPOINT).origin ? config.apiKey : '' }
  catch { return '' }
}

export async function readSpeechWav(request) {
  const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (type !== 'audio/wav') throw new AssistantError('speech_format', '语音须为 WAV 格式', 415)
  const tooLarge = () => new AssistantError('speech_too_long', '每段语音最多 30 秒', 413)
  if (Number(request.headers.get('content-length')) > MAX_WAV_BYTES) throw tooLarge()
  const bytes = await readStreamBytes(request.body, MAX_WAV_BYTES)
  if (!bytes) throw tooLarge()
  const valid = () => {
    if (bytes.length < 44 + 3200 || bytes.length % 2) return false
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return view.getUint32(0) === 0x52494646 && view.getUint32(4, true) === bytes.length - 8 &&
      view.getUint32(8) === 0x57415645 && view.getUint32(12) === 0x666d7420 && view.getUint32(16, true) === 16 &&
      view.getUint16(20, true) === 1 && view.getUint16(22, true) === 1 && view.getUint32(24, true) === 16_000 &&
      view.getUint32(28, true) === 32_000 && view.getUint16(32, true) === 2 && view.getUint16(34, true) === 16 &&
      view.getUint32(36) === 0x64617461 && view.getUint32(40, true) === bytes.length - 44
  }
  if (!valid()) throw new AssistantError('speech_format', '录音太短或格式无效，请重试', 422)
  return bytes
}

export async function transcribeSpeech(bytes, key, { fetchImpl = fetch, signal } = {}) {
  const boundary = 'weshirt-' + crypto.randomUUID()
  const prefix = encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`)
  const suffix = encoder.encode(`\r\n--${boundary}--\r\n`)
  const body = new Uint8Array(prefix.length + bytes.length + suffix.length)
  body.set(prefix)
  body.set(bytes, prefix.length)
  body.set(suffix, prefix.length + bytes.length)
  const controller = new AbortController()
  const stop = () => controller.abort()
  if (signal?.aborted) stop()
  else signal?.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(stop, 22_000)
  try {
    const response = await fetchImpl(ASR_ENDPOINT, {
      method: 'POST', redirect: 'error', signal: controller.signal, body,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'multipart/form-data; boundary=' + boundary },
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      if (response.status === 429) throw new AssistantError('speech_rate_limit', '语音服务繁忙，请稍后再试', 429)
      throw new AssistantError('speech_provider', '语音服务暂时无法识别，请稍后重试', 502)
    }
    const raw = await readStreamBytes(response.body, 16_384)
    const output = raw ? JSON.parse(new TextDecoder().decode(raw)) : null
    const text = typeof output?.text === 'string' ? Array.from(output.text.trim()).slice(0, 1800).join('') : ''
    if (!text) throw new AssistantError('speech_empty', '没有听清，请再说一次', 422)
    return { text }
  } catch (error) {
    if (error instanceof AssistantError) throw error
    throw new AssistantError('speech_unavailable', '暂时无法连接语音识别服务，请重试', 503)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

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
