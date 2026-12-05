import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import WebSocket from 'ws'
import { issueToken } from '../packages/core/auth.js'
import {
  DEFAULT_VOLCENGINE_ASR_RESOURCE_ID,
  DEFAULT_VOLCENGINE_ASR_URL,
  MSG_ERROR_RESPONSE,
  MSG_FULL_SERVER_RESPONSE,
  buildVolcengineHandshakeHeaders,
  computePcm16Rms,
  decodeServerFrame,
  encodeAudioChunk,
  encodeFullClientRequest,
  volcengineAsrConfig,
} from '../packages/core/volcengine-asr.js'
import { createMemoryStore } from '../packages/core/store.js'
import { createApp } from '../server/app.js'
import { attachAssistantSpeechServer } from '../server/assistant-speech.js'
import { assistantRefusalGuard } from '../server/assistant-refusal.js'

const TEST_SECRET = 'test-auth-secret-for-volcengine-asr-unit-tests'
const TEST_VOLC_KEY = 'synthetic-volcengine-asr-test-key-not-real'

function makeServerResponseFrame(payloadObj, { flags = 0x01, sequence = 1, compress = true } = {}) {
  const jsonBytes = Buffer.from(JSON.stringify(payloadObj), 'utf8')
  const body = compress ? gzipSync(jsonBytes) : jsonBytes
  const hasSeq = (flags & 0x01) !== 0 || flags === 0x03
  const headerLen = 4 + (hasSeq ? 4 : 0) + 4
  const frame = Buffer.allocUnsafe(headerLen + body.length)
  frame[0] = 0x11
  frame[1] = (MSG_FULL_SERVER_RESPONSE << 4) | (flags & 0x0F)
  frame[2] = (0x1 << 4) | (compress ? 0x1 : 0x0)
  frame[3] = 0x00
  let offset = 4
  if (hasSeq) {
    frame.writeInt32BE(sequence, offset)
    offset += 4
  }
  frame.writeUInt32BE(body.length, offset)
  offset += 4
  body.copy(frame, offset)
  return frame
}

function makeServerErrorFrame(errorCode, message, { compress = false } = {}) {
  const msgBytes = compress ? gzipSync(Buffer.from(message, 'utf8')) : Buffer.from(message, 'utf8')
  const frame = Buffer.allocUnsafe(12 + msgBytes.length)
  frame[0] = 0x11
  frame[1] = (MSG_ERROR_RESPONSE << 4) | 0x00
  frame[2] = compress ? 0x01 : 0x00
  frame[3] = 0x00
  frame.writeUInt32BE(errorCode, 4)
  frame.writeUInt32BE(msgBytes.length, 8)
  msgBytes.copy(frame, 12)
  return frame
}

class MockUpstreamWebSocket extends EventEmitter {
  constructor(url, options) {
    super()
    this.url = url
    this.options = options
    this.readyState = 0
    this.sentFrames = []
    queueMicrotask(() => {
      if (this.readyState === 0) {
        this.readyState = 1
        this.emit('open')
      }
    })
  }

  send(frame) {
    this.sentFrames.push(Buffer.from(frame))
    this.emit('mock-send', Buffer.from(frame))
  }

  pushServerFrame(frame) {
    if (this.readyState === 1) {
      this.emit('message', frame, true)
    }
  }

  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }

  terminate() {
    this.close()
  }
}

test('volcengine-asr: full client frame and audio chunk binary V3 framing + gzip round-trip', () => {
  const cfg = volcengineAsrConfig({ VOLCENGINE_ASR_API_KEY: TEST_VOLC_KEY })
  assert.equal(cfg.configured, true)
  assert.equal(cfg.resourceId, DEFAULT_VOLCENGINE_ASR_RESOURCE_ID)
  assert.equal(cfg.url, DEFAULT_VOLCENGINE_ASR_URL)

  const headers = buildVolcengineHandshakeHeaders(cfg, 'connect-id-123')
  assert.equal(headers['x-api-key'], TEST_VOLC_KEY)
  assert.equal(headers['X-Api-Resource-Id'], DEFAULT_VOLCENGINE_ASR_RESOURCE_ID)
  assert.equal(headers['X-Api-Connect-Id'], 'connect-id-123')

  const fullFrame = encodeFullClientRequest({ uid: 'u_demo123' })
  assert.equal(fullFrame[0], 0x11)
  assert.equal(fullFrame[1], 0x10)
  assert.equal(fullFrame[2], 0x11)
  assert.equal(fullFrame[3], 0x00)
  const payloadLen = fullFrame.readUInt32BE(4)
  assert.equal(payloadLen, fullFrame.length - 8)
  const decodedJson = JSON.parse(gunzipSync(fullFrame.subarray(8)).toString('utf8'))
  assert.equal(decodedJson.user.uid, 'u_demo123')
  assert.deepEqual(decodedJson.audio, {
    format: 'pcm',
    codec: 'raw',
    sample_rate: 16000,
    bits: 16,
    channel: 1,
  })
  assert.equal(decodedJson.request.model_name, 'bigmodel')
  assert.equal(decodedJson.request.enable_itn, true)
  assert.equal(decodedJson.request.enable_punc, true)
  assert.equal(decodedJson.request.result_type, 'single')
  assert.equal(decodedJson.request.vad_segment_duration, 3000)
  assert.equal(decodedJson.request.end_window_size, 3000)

  const pcmChunk = Buffer.alloc(3200, 0x12)
  const midAudio = encodeAudioChunk(pcmChunk, { isLast: false })
  assert.equal(midAudio[0], 0x11)
  assert.equal(midAudio[1], 0x20)
  assert.equal(midAudio[2], 0x01)
  assert.equal(midAudio[3], 0x00)
  assert.equal(midAudio.readUInt32BE(4), midAudio.length - 8)
  assert.deepEqual(gunzipSync(midAudio.subarray(8)), pcmChunk)

  const lastAudio = encodeAudioChunk(Buffer.alloc(0), { isLast: true })
  assert.equal(lastAudio[0], 0x11)
  assert.equal(lastAudio[1], 0x22)
  assert.equal(lastAudio[2], 0x01)
  assert.equal(gunzipSync(lastAudio.subarray(8)).length, 0)
})

test('volcengine-asr: decodes partial, definite final, uncompressed, and 0xF error server frames', () => {
  const partialRaw = makeServerResponseFrame({
    result: { text: '桂园有空', utterances: [{ text: '桂园有空', definite: false }] },
  }, { flags: 0x01, sequence: 2, compress: true })
  const partial = decodeServerFrame(partialRaw)
  assert.equal(partial.kind, 'response')
  assert.equal(partial.sequence, 2)
  assert.equal(partial.isLast, false)
  assert.equal(partial.definite, false)
  assert.equal(partial.text, '桂园有空')

  const finalRaw = makeServerResponseFrame({
    result: { text: '桂园有空洗衣机吗？', utterances: [{ text: '桂园有空洗衣机吗？', definite: true }] },
  }, { flags: 0x03, sequence: -3, compress: true })
  const finalFrame = decodeServerFrame(finalRaw)
  assert.equal(finalFrame.kind, 'response')
  assert.equal(finalFrame.sequence, -3)
  assert.equal(finalFrame.isLast, true)
  assert.equal(finalFrame.definite, true)
  assert.equal(finalFrame.text, '桂园有空洗衣机吗？')

  const plainNoSeqRaw = makeServerResponseFrame({
    result: { text: '三号机快好了' },
  }, { flags: 0x00, compress: false })
  const plainNoSeq = decodeServerFrame(plainNoSeqRaw)
  assert.equal(plainNoSeq.sequence, null)
  assert.equal(plainNoSeq.text, '三号机快好了')

  const errRaw = makeServerErrorFrame(45000001, JSON.stringify({ message: 'invalid parameter' }))
  const errFrame = decodeServerFrame(errRaw)
  assert.equal(errFrame.kind, 'error')
  assert.equal(errFrame.errorCode, 45000001)
  assert.equal(errFrame.message, 'invalid parameter')

  const loudPcm = Buffer.alloc(3200)
  for (let i = 0; i < 1600; i++) loudPcm.writeInt16LE(10000, i * 2)
  assert.ok(computePcm16Rms(loudPcm) > 0.25)
  assert.equal(computePcm16Rms(Buffer.alloc(3200)), 0)
})

test('assistant-speech relay: enforces auth, suspension, config, streaming bridge, and no-speech timeout', async () => {
  const store = createMemoryStore()
  await store.put('user:u_voice1', { id: 'u_voice1', nick: '语音测试同学', dormBuilding: 'guiyuan' })
  await store.put('user:u_blocked', { id: 'u_blocked', nick: '受限同学', dormBuilding: 'guiyuan' })
  const refusals = assistantRefusalGuard(store)
  await refusals.record('u_blocked', true)
  await refusals.record('u_blocked', true)
  await refusals.record('u_blocked', true)

  const env = {
    AUTH_SECRET: TEST_SECRET,
    VOLCENGINE_ASR_API_KEY: TEST_VOLC_KEY,
    VOLCENGINE_ASR_RESOURCE_ID: DEFAULT_VOLCENGINE_ASR_RESOURCE_ID,
  }
  const validToken = await issueToken('u_voice1', TEST_SECRET)
  const blockedToken = await issueToken('u_blocked', TEST_SECRET)

  // Verify GET /api/assistant/status exposes speechStreamingAvailable
  const app = createApp({ store, env })
  const statusRes = await app.fetch(new Request('https://weshirt.laoker.cc/api/assistant/status', {
    headers: { Authorization: `Bearer ${validToken}` },
  }))
  assert.equal(statusRes.status, 200)
  const statusJson = await statusRes.json()
  assert.equal(statusJson.speechStreamingAvailable, true)
  assert.equal(statusJson.voiceRecognitionReady, true)

  const appNoKey = createApp({ store, env: { AUTH_SECRET: TEST_SECRET } })
  const statusNoKey = await (await appNoKey.fetch(new Request('https://weshirt.laoker.cc/api/assistant/status', {
    headers: { Authorization: `Bearer ${validToken}` },
  }))).json()
  assert.equal(statusNoKey.speechStreamingAvailable, false)

  // Launch HTTP server with speech relay attached
  let lastUpstream = null
  const httpServer = createServer((_req, res) => { res.statusCode = 404; res.end() })
  const relay = attachAssistantSpeechServer(httpServer, {
    store,
    env,
    initialNoSpeechMs: 250,
    maxDurationMs: 5000,
    finalFlushMs: 200,
    wsFactory(url, options) {
      lastUpstream = new MockUpstreamWebSocket(url, options)
      return lastUpstream
    },
  })

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const port = httpServer.address().port
  const wsUrl = `ws://127.0.0.1:${port}/api/assistant/speech/stream`

  try {
    // 1. Unauthenticated rejected with 401
    await assert.rejects(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl)
        ws.on('open', resolve)
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)))
        ws.on('error', () => {})
      }),
      /HTTP_401/
    )

    // 2. Suspended user rejected with 403
    await assert.rejects(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${blockedToken}` } })
        ws.on('open', resolve)
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)))
        ws.on('error', () => {})
      }),
      /HTTP_403/
    )

    // 3. Authenticated streaming bridge: ready -> PCM audio -> partial -> stop -> final + done
    const received = []
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${validToken}`, 'X-WeShirt-Client': 'ios' },
      })
      ws.on('error', reject)
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString('utf8'))
        received.push(msg)
        if (msg.type === 'ready') {
          const voicedPcm = Buffer.alloc(3200)
          for (let i = 0; i < 1600; i++) voicedPcm.writeInt16LE(6000, i * 2)
          ws.send(voicedPcm)
          setTimeout(() => {
            lastUpstream.pushServerFrame(makeServerResponseFrame({
              result: { text: '现在有空机器吗', utterances: [{ definite: false }] },
            }, { flags: 0x01, sequence: 1 }))
            ws.send(JSON.stringify({ type: 'stop' }))
            setTimeout(() => {
              lastUpstream.pushServerFrame(makeServerResponseFrame({
                result: { text: '现在有空机器吗？', utterances: [{ definite: true }] },
              }, { flags: 0x03, sequence: -2 }))
            }, 25)
          }, 25)
        }
        if (msg.type === 'done') resolve()
      })
    })

    assert.equal(lastUpstream.options.headers['x-api-key'], TEST_VOLC_KEY)
    assert.equal(lastUpstream.options.headers['X-Api-Resource-Id'], DEFAULT_VOLCENGINE_ASR_RESOURCE_ID)
    assert.ok(lastUpstream.sentFrames.length >= 3)
    assert.equal(lastUpstream.sentFrames[0][1], 0x10) // full client request
    assert.equal(lastUpstream.sentFrames[1][1], 0x20) // mid audio chunk
    assert.equal(lastUpstream.sentFrames.at(-1)[1], 0x22) // last audio chunk on stop
    assert.deepEqual(received.map(m => m.type), ['ready', 'partial', 'final', 'done'])
    assert.equal(received[1].text, '现在有空机器吗')
    assert.equal(received[2].text, '现在有空机器吗？')
    assert.equal(received[2].definite, true)
    assert.equal(received[3].text, '现在有空机器吗？')

    // 4. Initial no-speech timeout closes cleanly with done
    const timeoutEvents = []
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${validToken}` },
      })
      ws.on('error', reject)
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString('utf8'))
        timeoutEvents.push(msg)
        if (msg.type === 'done') resolve()
      })
    })
    assert.equal(timeoutEvents[0].type, 'ready')
    assert.equal(timeoutEvents.at(-1).type, 'done')
    assert.equal(timeoutEvents.at(-1).reason, 'initial_no_speech_timeout')

    // 5. Upstream 0xF error frame surfaces sanitized error without leaking API key
    const errEvents = []
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${validToken}` },
      })
      ws.on('error', reject)
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString('utf8'))
        errEvents.push(msg)
        if (msg.type === 'ready') {
          lastUpstream.pushServerFrame(makeServerErrorFrame(45000002, 'provider rejected frame'))
        }
        if (msg.type === 'error') resolve()
      })
    })
    assert.equal(errEvents.at(-1).type, 'error')
    assert.equal(errEvents.at(-1).code, 'upstream_45000002')
    assert.equal(JSON.stringify(errEvents).includes(TEST_VOLC_KEY), false)
  } finally {
    await relay.close()
    await new Promise(resolve => httpServer.close(resolve))
  }

  // 6. Unconfigured VOLCENGINE_ASR_API_KEY rejects upgrade with 503
  const noKeyServer = createServer((_req, res) => { res.statusCode = 404; res.end() })
  const noKeyRelay = attachAssistantSpeechServer(noKeyServer, {
    store,
    env: { AUTH_SECRET: TEST_SECRET },
  })
  await new Promise(resolve => noKeyServer.listen(0, '127.0.0.1', resolve))
  const noKeyPort = noKeyServer.address().port
  try {
    await assert.rejects(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${noKeyPort}/api/assistant/speech/stream`, {
          headers: { Authorization: `Bearer ${validToken}` },
        })
        ws.on('open', resolve)
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)))
        ws.on('error', () => {})
      }),
      /HTTP_503/
    )
  } finally {
    await noKeyRelay.close()
    await new Promise(resolve => noKeyServer.close(resolve))
  }
})
