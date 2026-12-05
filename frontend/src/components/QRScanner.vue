<template><div class="scanner"><van-button size="small" :loading="busy" @click="start">{{stream?'停止扫描':'相机扫码'}}</van-button><label class="scan-file">从图片识别<input type="file" accept="image/*" @change="file" /></label><video v-show="stream" ref="video" muted playsinline /><p v-if="error" role="status">{{error}}</p></div></template>
<script setup>
import { ref, onUnmounted, nextTick } from 'vue'
const emit = defineEmits(['result'])
const video = ref(null), stream = ref(null), busy = ref(false), error = ref('')
let frame = 0, tick = 0, session = 0, disposed = false
let decoderPromise = null, decoderFn = null, scanCanvas = null, scanCtx = null
function loadDecoder() {
  if (decoderFn) return Promise.resolve(decoderFn)
  decoderPromise ||= import('jsqr').then((mod) => { decoderFn = mod.default || mod; return decoderFn }).catch((e) => { decoderPromise = null; throw e })
  return decoderPromise
}
function stop() {
  session++
  cancelAnimationFrame(frame)
  frame = 0
  stream.value?.getTracks().forEach((t) => t.stop())
  if (video.value) video.value.srcObject = null
  stream.value = null
}
function decode(source, width, height, jsQR) {
  if (!width || !height || !jsQR) return null
  const scale = Math.min(1, 800 / Math.max(width, height))
  const w = Math.max(1, Math.round(width * scale))
  const h = Math.max(1, Math.round(height * scale))
  if (!scanCanvas) {
    scanCanvas = document.createElement('canvas')
    scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true })
  }
  if (!scanCtx) return null
  if (scanCanvas.width !== w || scanCanvas.height !== h) {
    scanCanvas.width = w
    scanCanvas.height = h
  }
  scanCtx.drawImage(source, 0, 0, w, h)
  const pixels = scanCtx.getImageData(0, 0, w, h)
  return jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' })?.data
}
function detected(value) { if (!value) return false; stop(); emit('result', value); return true }
function loop(time) {
  if (disposed || !stream.value) return
  if (time - tick > 300 && video.value?.readyState >= 2) {
    tick = time
    try { if (detected(decode(video.value, video.value.videoWidth, video.value.videoHeight, decoderFn))) return } catch {}
  }
  frame = requestAnimationFrame(loop)
}
async function start() {
  if (stream.value) { stop(); return }
  if (busy.value) return
  const current = ++session
  busy.value = true
  error.value = ''
  let media = null
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('此浏览器无法使用相机，请从二维码图片识别')
    const jsQR = await loadDecoder()
    if (disposed || current !== session || !jsQR) return
    media = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
    if (disposed || current !== session) {
      media.getTracks().forEach((t) => t.stop())
      return
    }
    stream.value = media
    await nextTick()
    if (disposed || current !== session || !video.value) { stop(); return }
    video.value.srcObject = media
    await video.value.play()
    if (disposed || current !== session) { stop(); return }
    frame = requestAnimationFrame(loop)
  } catch (e) {
    media?.getTracks().forEach((t) => t.stop())
    stop()
    if (!disposed) error.value = e.name === 'NotAllowedError' ? '相机权限未开启，可从图片识别' : e.message
  } finally {
    if (!disposed) busy.value = false
  }
}
async function file(e) {
  const f = e.target.files?.[0]
  e.target.value = ''
  if (!f) return
  if (f.size > 10000000) { error.value = '图片请小于10MB'; return }
  busy.value = true
  error.value = ''
  let bitmap
  try {
    const jsQR = await loadDecoder()
    if (disposed || !jsQR) return
    bitmap = await createImageBitmap(f)
    if (!disposed && !detected(decode(bitmap, bitmap.width, bitmap.height, jsQR))) {
      error.value = '未识别到二维码，请选择清晰完整的图片'
    }
  } catch {
    if (!disposed) error.value = '图片读取失败，可粘贴邀请链接'
  } finally {
    bitmap?.close()
    if (!disposed) busy.value = false
  }
}
onUnmounted(() => { disposed = true; stop(); scanCanvas = null; scanCtx = null })
</script>
<style scoped>.scanner{margin:12px 0}.scanner video{display:block;width:100%;max-height:300px;border-radius:12px;margin-top:10px}.scan-file{display:inline-block;border:1px solid var(--border);border-radius:6px;padding:6px 10px;margin-left:8px;font-size:12px;cursor:pointer}.scan-file input{display:none}.scanner p{font-size:12px;color:#fbbf24}</style>
