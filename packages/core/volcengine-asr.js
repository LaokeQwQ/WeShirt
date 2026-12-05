import { randomUUID } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import WebSocket from 'ws'

export const DEFAULT_VOLCENGINE_ASR_URL = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async'
export const DEFAULT_VOLCENGINE_ASR_RESOURCE_ID = 'volc.seedasr.sauc.duration'

export const VOLCENGINE_HEADER_BYTE0 = 0x11
export const MSG_FULL_CLIENT_REQUEST = 0x1
export const MSG_AUDIO_ONLY_REQUEST = 0x2
export const MSG_FULL_SERVER_RESPONSE = 0x9
export const MSG_ERROR_RESPONSE = 0xF

export const FLAG_NONE = 0x0
export const FLAG_POS_SEQUENCE = 0x1
export const FLAG_LAST_PACKET = 0x2
export const FLAG_NEG_SEQUENCE = 0x3

export const SERIAL_NONE = 0x0
export const SERIAL_JSON = 0x1
export const COMPRESS_NONE = 0x0
export const COMPRESS_GZIP = 0x1

const MAX_DECOMPRESSED_BYTES = 1024 * 1024

export class VolcengineASRError extends Error {
  constructor(code, message, status = 502) {
    super(message)
    this.code = code
    this.status = status
  }
}

export function volcengineAsrConfig(env = process.env) {
  const apiKey = typeof env?.VOLCENGINE_ASR_API_KEY === 'string' ? env.VOLCENGINE_ASR_API_KEY.trim() : ''
  const resourceId = typeof env?.VOLCENGINE_ASR_RESOURCE_ID === 'string' && env.VOLCENGINE_ASR_RESOURCE_ID.trim()
    ? env.VOLCENGINE_ASR_RESOURCE_ID.trim()
    : DEFAULT_VOLCENGINE_ASR_RESOURCE_ID
  const rawUrl = typeof env?.VOLCENGINE_ASR_URL === 'string' && env.VOLCENGINE_ASR_URL.trim()
    ? env.VOLCENGINE_ASR_URL.trim()
    : DEFAULT_VOLCENGINE_ASR_URL
  let validUrl = false
  try {
    const parsed = new URL(rawUrl)
    validUrl = parsed.protocol === 'wss:' || parsed.protocol === 'ws:'
  } catch {
    validUrl = false
  }
  return {
    configured: Boolean(apiKey) && validUrl,
    apiKey,
    resourceId,
    url: validUrl ? rawUrl : DEFAULT_VOLCENGINE_ASR_URL,
  }
}

export function buildVolcengineHandshakeHeaders(config, connectId = randomUUID()) {
  return {
    'x-api-key': config.apiKey,
    'X-Api-Resource-Id': config.resourceId,
    'X-Api-Connect-Id': connectId,
  }
}

/**
 * Builds the Volcengine Doubao V3 SAUC initial full-client JSON+gzip binary frame.
 * Header: [0x11, 0x10, 0x11, 0x00], followed by 4-byte uint32 BE payload length and gzipped JSON.
 */
export function encodeFullClientRequest({
  uid = 'anonymous',
  modelName = 'bigmodel',
  vadSegmentDuration = 3000,
  endWindowSize = 3000,
} = {}) {
  const payloadObj = {
    user: { uid: String(uid || 'anonymous').slice(0, 128) },
    audio: {
      format: 'pcm',
      codec: 'raw',
      sample_rate: 16000,
      bits: 16,
      channel: 1,
    },
    request: {
      model_name: modelName,
      enable_itn: true,
      enable_punc: true,
      result_type: 'single',
      vad_segment_duration: vadSegmentDuration,
      end_window_size: endWindowSize,
    },
  }
  const jsonBytes = Buffer.from(JSON.stringify(payloadObj), 'utf8')
  const compressed = gzipSync(jsonBytes)
  const frame = Buffer.allocUnsafe(8 + compressed.length)
  frame[0] = VOLCENGINE_HEADER_BYTE0
  frame[1] = (MSG_FULL_CLIENT_REQUEST << 4) | FLAG_NONE // 0x10
  frame[2] = (SERIAL_JSON << 4) | COMPRESS_GZIP // 0x11
  frame[3] = 0x00
  frame.writeUInt32BE(compressed.length, 4)
  compressed.copy(frame, 8)
  return frame
}

/**
 * Builds a Volcengine Doubao V3 SAUC audio-only binary frame.
 * Header: [0x11, 0x20|0x22, 0x01|0x00, 0x00], followed by 4-byte uint32 BE payload length and audio bytes.
 */
export function encodeAudioChunk(pcmBytes = Buffer.alloc(0), { isLast = false, compress = true } = {}) {
  const raw = Buffer.isBuffer(pcmBytes) ? pcmBytes : Buffer.from(pcmBytes)
  const body = compress ? gzipSync(raw) : raw
  const frame = Buffer.allocUnsafe(8 + body.length)
  frame[0] = VOLCENGINE_HEADER_BYTE0
  frame[1] = (MSG_AUDIO_ONLY_REQUEST << 4) | (isLast ? FLAG_LAST_PACKET : FLAG_NONE) // 0x22 or 0x20
  frame[2] = (SERIAL_NONE << 4) | (compress ? COMPRESS_GZIP : COMPRESS_NONE) // 0x01 or 0x00
  frame[3] = 0x00
  frame.writeUInt32BE(body.length, 4)
  body.copy(frame, 8)
  return frame
}

/**
 * Decodes a Volcengine Doubao V3 SAUC server binary frame (0x9 full response or 0xF error response).
 */
export function decodeServerFrame(rawFrame) {
  const buf = Buffer.isBuffer(rawFrame) ? rawFrame : Buffer.from(rawFrame)
  if (buf.length < 4) {
    throw new VolcengineASRError('frame_too_short', '上游语音帧过短', 502)
  }
  const version = (buf[0] >> 4) & 0x0F
  const headerSize = (buf[0] & 0x0F) * 4
  if (version !== 0x1 || headerSize < 4 || headerSize > buf.length) {
    throw new VolcengineASRError('invalid_header', '上游语音协议头无效', 502)
  }
  const msgType = (buf[1] >> 4) & 0x0F
  const flags = buf[1] & 0x0F
  const serial = (buf[2] >> 4) & 0x0F
  const compress = buf[2] & 0x0F

  let offset = headerSize

  if (msgType === MSG_FULL_SERVER_RESPONSE) {
    let sequence = null
    if ((flags & FLAG_POS_SEQUENCE) !== 0 || flags === FLAG_NEG_SEQUENCE) {
      if (offset + 4 > buf.length) {
        throw new VolcengineASRError('truncated_sequence', '上游语音帧缺少序号字段', 502)
      }
      sequence = buf.readInt32BE(offset)
      offset += 4
    }
    const isLast = (flags & FLAG_LAST_PACKET) !== 0 || (sequence !== null && sequence < 0)
    if (offset + 4 > buf.length) {
      throw new VolcengineASRError('truncated_length', '上游语音帧缺少负载长度', 502)
    }
    const payloadSize = buf.readUInt32BE(offset)
    offset += 4
    if (offset + payloadSize > buf.length) {
      throw new VolcengineASRError('truncated_payload', '上游语音帧负载截断', 502)
    }
    let payloadBytes = buf.subarray(offset, offset + payloadSize)
    if (compress === COMPRESS_GZIP && payloadBytes.length > 0) {
      try {
        payloadBytes = gunzipSync(payloadBytes, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
      } catch {
        throw new VolcengineASRError('decompress_failed', '上游语音数据解压失败', 502)
      }
    }
    let payload = null
    if (serial === SERIAL_JSON && payloadBytes.length > 0) {
      try {
        payload = JSON.parse(payloadBytes.toString('utf8'))
      } catch {
        throw new VolcengineASRError('invalid_json', '上游语音 JSON 解析失败', 502)
      }
    }
    const text = typeof payload?.result?.text === 'string' ? payload.result.text : ''
    const utterances = Array.isArray(payload?.result?.utterances) ? payload.result.utterances : []
    const definite = isLast || utterances.some(u => u?.definite === true)
    return {
      kind: 'response',
      sequence,
      isLast,
      text,
      definite,
      payload,
    }
  }

  if (msgType === MSG_ERROR_RESPONSE) {
    if (offset + 8 > buf.length) {
      throw new VolcengineASRError('truncated_error', '上游错误帧格式异常', 502)
    }
    const errorCode = buf.readUInt32BE(offset)
    offset += 4
    const msgSize = buf.readUInt32BE(offset)
    offset += 4
    if (offset + msgSize > buf.length) {
      throw new VolcengineASRError('truncated_error_message', '上游错误帧内容截断', 502)
    }
    let msgBytes = buf.subarray(offset, offset + msgSize)
    if (compress === COMPRESS_GZIP && msgBytes.length > 0) {
      try {
        msgBytes = gunzipSync(msgBytes, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
      } catch {
        msgBytes = Buffer.from('上游语音识别返回错误', 'utf8')
      }
    }
    const rawMsg = msgBytes.toString('utf8').trim()
    let message = rawMsg
    if (rawMsg.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawMsg)
        if (typeof parsed?.message === 'string' && parsed.message.trim()) message = parsed.message.trim()
        else if (typeof parsed?.error === 'string' && parsed.error.trim()) message = parsed.error.trim()
      } catch { /* keep raw string */ }
    }
    return {
      kind: 'error',
      errorCode,
      message: message || '语音识别服务返回异常',
    }
  }

  throw new VolcengineASRError('unsupported_frame', '上游返回了未支持的语音帧类型', 502)
}

/**
 * Computes normalized RMS energy in [0, 1] for 16-bit signed little-endian PCM bytes.
 */
export function computePcm16Rms(pcmBytes) {
  const buf = Buffer.isBuffer(pcmBytes) ? pcmBytes : Buffer.from(pcmBytes)
  const samples = Math.floor(buf.length / 2)
  if (samples <= 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples; i++) {
    const s = buf.readInt16LE(i * 2) / 32768
    sumSq += s * s
  }
  return Math.min(1, Math.max(0, Math.sqrt(sumSq / samples)))
}

/**
 * Opens and manages an upstream Volcengine Doubao V3 SAUC streaming ASR session.
 */
export function createVolcengineAsrSession({
  env = process.env,
  uid = 'anonymous',
  connectId = randomUUID(),
  wsFactory,
  onReady = () => {},
  onResult = () => {},
  onError = () => {},
  onClose = () => {},
} = {}) {
  const config = volcengineAsrConfig(env)
  if (!config.configured) {
    throw new VolcengineASRError('speech_not_configured', '实时语音识别服务尚未配置', 503)
  }

  const headers = buildVolcengineHandshakeHeaders(config, connectId)
  const upstream = typeof wsFactory === 'function'
    ? wsFactory(config.url, { headers })
    : new WebSocket(config.url, { headers, handshakeTimeout: 10_000 })

  let opened = false
  let closed = false
  let finished = false
  const pendingAudio = []
  const MAX_PENDING_CHUNKS = 20

  const sendBinary = frame => {
    if (closed || upstream.readyState !== 1) return false
    try {
      upstream.send(frame, { binary: true })
      return true
    } catch {
      return false
    }
  }

  upstream.on('open', () => {
    if (closed) return
    opened = true
    sendBinary(encodeFullClientRequest({ uid }))
    while (pendingAudio.length > 0 && !closed) {
      const next = pendingAudio.shift()
      sendBinary(encodeAudioChunk(next, { isLast: false }))
    }
    if (finished && !closed) {
      sendBinary(encodeAudioChunk(Buffer.alloc(0), { isLast: true }))
    }
    onReady()
  })

  upstream.on('message', (data, isBinary) => {
    if (closed) return
    if (!isBinary && !Buffer.isBuffer(data) && !(data instanceof Uint8Array)) return
    try {
      const decoded = decodeServerFrame(data)
      if (decoded.kind === 'error') {
        onError(new VolcengineASRError(`upstream_${decoded.errorCode}`, '实时语音识别服务返回错误，请重试', 502))
        close()
        return
      }
      onResult(decoded)
    } catch (error) {
      onError(error instanceof VolcengineASRError ? error : new VolcengineASRError('decode_failed', '语音识别数据解析失败', 502))
      close()
    }
  })

  upstream.on('error', () => {
    if (closed) return
    onError(new VolcengineASRError('upstream_network', '实时语音识别上游连接异常，请稍后重试', 502))
    close()
  })

  upstream.on('close', () => {
    if (closed) return
    closed = true
    pendingAudio.length = 0
    onClose()
  })

  function sendAudio(pcmBytes) {
    if (closed || finished) return false
    const buf = Buffer.isBuffer(pcmBytes) ? pcmBytes : Buffer.from(pcmBytes)
    if (buf.length === 0) return true
    if (!opened) {
      if (pendingAudio.length >= MAX_PENDING_CHUNKS) pendingAudio.shift()
      pendingAudio.push(buf)
      return true
    }
    return sendBinary(encodeAudioChunk(buf, { isLast: false }))
  }

  function finish() {
    if (closed || finished) return
    finished = true
    if (opened) {
      sendBinary(encodeAudioChunk(Buffer.alloc(0), { isLast: true }))
    }
  }

  function close() {
    if (closed) return
    closed = true
    pendingAudio.length = 0
    try {
      if (upstream.readyState === 0 || upstream.readyState === 1) upstream.close(1000)
    } catch {
      try { upstream.terminate?.() } catch { /* ignore */ }
    }
  }

  return { connectId, sendAudio, finish, close }
}
