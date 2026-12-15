import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { ref, nextTick } from 'vue'
import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc'
import jsQR from 'jsqr'
import { createSingleFlight } from '../frontend/src/loginFlow.js'
import { sanitizeLinkElement } from '../frontend/src/safeMarkdown.js'

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8')
const strip = (src) => src.replace(/^import[^\n]*\n/gm, '').replace(/^export /gm, '').replace(/^\{ BASE \}\s*;?/gm, '')

test('Vant style registration includes image-preview stylesheet and index.html allows user zoom', async () => {
  const vant = await read('../frontend/src/vant.js')
  const html = await read('../frontend/index.html')
  assert.match(vant, /vant\/es\/image-preview\/style\/index\.mjs/)
  assert.equal(/user-scalable=no|maximum-scale=1/.test(html), false)
})

test('all updated Vue SFC views and components compile cleanly', async () => {
  const files = [
    '../frontend/src/App.vue',
    '../frontend/src/views/Board.vue',
    '../frontend/src/views/RoomEntry.vue',
    '../frontend/src/views/Room3D.vue',
    '../frontend/src/views/Task.vue',
    '../frontend/src/views/Messages.vue',
    '../frontend/src/views/Social.vue',
    '../frontend/src/views/Assistant.vue',
    '../frontend/src/views/Settings.vue',
    '../frontend/src/views/Login.vue',
    '../frontend/src/views/Display.vue',
    '../frontend/src/views/Inspection.vue',
    '../frontend/src/views/Admin.vue',
    '../frontend/src/views/AdminDetail.vue',
    '../frontend/src/components/AnnouncementSplash.vue',
    '../frontend/src/components/QueueNotices.vue',
    '../frontend/src/components/MachineCard.vue',
    '../frontend/src/components/QueuePanel.vue',
    '../frontend/src/components/SocialInbox.vue',
    '../frontend/src/components/QRScanner.vue',
    '../frontend/src/components/QRCode.vue',
    '../frontend/src/components/AssistantMarkdown.vue',
    '../frontend/src/components/MarkdownView.vue',
    '../frontend/src/components/AdminAnnouncements.vue',
    '../frontend/src/components/AdminTelemetry.vue',
    '../frontend/src/components/AdminAI.vue',
  ]
  for (const file of files) {
    const source = await read(file)
    const { descriptor, errors } = parse(source, { filename: file })
    assert.deepEqual(errors, [], file)
    const compiled = compileScript(descriptor, { id: file })
    const template = compileTemplate({
      source: descriptor.template.content,
      filename: file,
      id: file,
      compilerOptions: { bindingMetadata: compiled.bindings },
    })
    assert.deepEqual(template.errors, [], file)
  }
})

test('deep-link query parameters align across QueueNotices -> Task and sw.js -> Social', async () => {
  const notices = await read('../frontend/src/components/QueueNotices.vue')
  const task = await read('../frontend/src/views/Task.vue')
  const social = await read('../frontend/src/views/Social.vue')
  assert.match(notices, /query:\s*\{\s*machine:\s*notice\.machineId\s*\}/)
  assert.match(task, /route\.query\.machine\s*\|\|\s*route\.query\.machineId/)
  assert.match(social, /route\.query\.thread/)
  assert.match(social, /activeThread\.value\s*=\s*threadId/)
})

test('RoomEntry lets Room3D handle WebGL context loss recovery instead of capturing and unmounting immediately', async () => {
  const entry = await read('../frontend/src/views/RoomEntry.vue')
  const room = await read('../frontend/src/views/Room3D.vue')
  assert.equal(entry.includes('@webglcontextlost'), false)
  assert.match(room, /createSharedRoomAssets/)
  assert.match(room, /\/api\/occupancy\?dorm=/)
  assert.equal(room.includes('/api/occupancy?building=b1'), false)
})

test('safeMarkdown strips dangerous link protocols and enforces noopener noreferrer on external links', () => {
  const makeNode = (href) => {
    const attrs = new Map(href === null ? [] : [['href', href], ['target', '_top']])
    return {
      tagName: 'A',
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
      attrs,
    }
  }
  const ext = makeNode('https://example.com/guide')
  sanitizeLinkElement(ext)
  assert.equal(ext.attrs.get('href'), 'https://example.com/guide')
  assert.equal(ext.attrs.get('target'), '_blank')
  assert.equal(ext.attrs.get('rel'), 'noopener noreferrer')

  const rel = makeNode('/#/list')
  sanitizeLinkElement(rel)
  assert.equal(rel.attrs.get('href'), '/#/list')
  assert.equal(rel.attrs.has('target'), false)
  assert.equal(rel.attrs.has('rel'), false)

  for (const bad of ['javascript:alert(1)', 'data:text/html,hi', '//evil.example/x', 'vbscript:msgbox']) {
    const node = makeNode(bad)
    sanitizeLinkElement(node)
    assert.equal(node.attrs.has('href'), false, `must strip ${bad}`)
  }
})

test('api.js survives restricted storage, preserves token on transient 503 reauth, upgrades silent reauth, and clears state before logout timeout', async () => {
  const apiSource = strip(await read('../frontend/src/api.js'))
    .replaceAll('import.meta.env.VITE_API_BASE', "''")
    .replaceAll('import.meta.env.DEV', 'false')

  // 1. Restricted storage must not throw on load or getToken/setToken
  const throwingStorage = {
    getItem() { throw new Error('SecurityError') },
    setItem() { throw new Error('QuotaExceededError') },
    removeItem() { throw new Error('SecurityError') },
  }
  const safeClient = new Function('fetch', 'localStorage', 'createSingleFlight', 'track', 'getTelemetryContext',
    apiSource + '\nreturn { getToken, setToken, logout }')(
    async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    throwingStorage, createSingleFlight, () => {}, () => ({})
  )
  assert.equal(safeClient.getToken(), '')
  assert.doesNotThrow(() => safeClient.setToken('mem-token'))
  assert.equal(safeClient.getToken(), 'mem-token')

  // 2. Transient 503 during 401 reauth must NOT wipe token; concurrent silent + non-silent reauth must invoke onNeedLogin on 401
  const store = new Map([['ws_device', 'd'.repeat(32)], ['ws_token', 'existing-token']])
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) }
  let mode = '503'
  let authCalls = 0
  let releaseAuth
  const customFetch = async (url) => {
    if (url.includes('/api/auth/logout')) return new Promise(() => {})
    if (url.includes('/api/auth')) {
      authCalls++
      if (mode === 'hold-401') await new Promise((r) => { releaseAuth = r })
      if (mode === '503') return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503, headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify({ error: { message: 'unbound' } }), { status: 401, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 401, headers: { 'content-type': 'application/json' } })
  }
  const client = new Function('fetch', 'localStorage', 'createSingleFlight', 'track', 'getTelemetryContext',
    apiSource + '\nreturn { api, restoreDeviceSession, getToken, onNeedLogin, logout, NEED_LOGIN }')(
    customFetch, storage, createSingleFlight, () => {}, () => ({})
  )
  let loginPrompts = 0
  client.onNeedLogin(() => { loginPrompts++ })
  await assert.rejects(client.api('/api/tasks'), /busy|503/)
  assert.equal(client.getToken(), 'existing-token', 'transient 503 reauth failure must preserve token')

  mode = 'hold-401'
  const silent = client.restoreDeviceSession({ silent: true })
  const interactive = client.restoreDeviceSession({ silent: false })
  await new Promise((r) => setImmediate(r))
  releaseAuth()
  await assert.rejects(silent)
  await assert.rejects(interactive, (e) => e.message === client.NEED_LOGIN)
  assert.equal(authCalls, 2, 'concurrent reauth calls must coalesce into one /api/auth request')
  assert.equal(loginPrompts, 1, 'non-silent caller joining a silent reauth flight must trigger onNeedLogin')

  // 3. logout clears local token immediately even if /api/auth/logout hangs
  store.set('ws_token', 'to-clear')
  const hanging = client.logout()
  assert.equal(client.getToken(), '', 'logout must clear token synchronously before network response')
  assert.equal(store.has('ws_token'), false)
  assert.equal(store.has('ws_device'), false)
  void hanging
})

test('QRCode renders an invitation that the scanner decodes unchanged', async () => {
  const source = await read('../frontend/src/components/QRCode.vue')
  const script = strip(parse(source).descriptor.scriptSetup.content)
  const value = 'https://example.org/#/social?ticket=invite_123-456'
  const bindings = { ref, defineProps: () => ({ value, size: 224 }), watch() {}, onMounted() {}, onUnmounted() {} }
  const qr = new Function(...Object.keys(bindings), script + '\nreturn { canvas, draw, error }')(...Object.values(bindings))
  let image
  const context = {
    createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData(data) { image = data },
  }
  qr.canvas.value = { getContext: () => context }
  await qr.draw()
  assert.equal(qr.error.value, false)
  assert.deepEqual([...image.data.slice(0, 4)], [255, 255, 255, 255])
  assert.equal(jsQR(image.data, image.width, image.height)?.data, value)
})

test('QRScanner loads decoder before camera request (no track leak on decoder failure) and stops tracks on unmount', async () => {
  const source = await read('../frontend/src/components/QRScanner.vue')
  const rawScript = source.match(/<script setup>([\s\S]*?)<\/script>/)[1].replace(/^import[^\n]*\n/gm, '')

  // 1. If dynamic jsqr chunk loading fails (offline / weak network), camera must NOT be requested or leaked
  let failedMediaCalls = 0
  const failScript = rawScript.replace("import('jsqr')", "Promise.reject(new Error('chunk load failed'))")
  const failBindings = {
    ref, nextTick, onUnmounted() {}, defineEmits: () => () => {},
    navigator: { mediaDevices: { getUserMedia: async () => { failedMediaCalls++; return { getTracks: () => [] } } } },
    cancelAnimationFrame() {}, requestAnimationFrame: () => 1,
  }
  const failScanner = new Function(...Object.keys(failBindings), failScript + '\nreturn { start, stream, error }')(...Object.values(failBindings))
  await failScanner.start()
  assert.equal(failedMediaCalls, 0, 'getUserMedia must not be opened when decoder chunk fails to load')
  assert.equal(failScanner.stream.value, null)
  assert.match(failScanner.error.value, /chunk load failed/)

  // 2. If unmounted while getUserMedia is pending, acquired tracks are stopped immediately
  let resolveMedia, notifyRequested
  const mediaRequested = new Promise((r) => { notifyRequested = r })
  let stopped = 0
  const unmounts = []
  const bindings = {
    ref, nextTick,
    onUnmounted: (fn) => unmounts.push(fn),
    defineEmits: () => () => {},
    navigator: { mediaDevices: { getUserMedia: () => { notifyRequested(); return new Promise((r) => { resolveMedia = r }) } } },
    cancelAnimationFrame() {},
    requestAnimationFrame: () => 1,
  }
  const scanner = new Function(...Object.keys(bindings), rawScript + '\nreturn { start, stop, stream }')(...Object.values(bindings))
  const starting = scanner.start()
  await mediaRequested
  unmounts.forEach((fn) => fn())
  resolveMedia({ getTracks: () => [{ stop() { stopped++ } }] })
  await starting
  assert.equal(stopped, 1, 'pending getUserMedia tracks must be stopped immediately after unmount')
  assert.equal(scanner.stream.value, null)
})
