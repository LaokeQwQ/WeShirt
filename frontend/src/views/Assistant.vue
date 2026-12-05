<template>
  <main class="assistant-page page">
    <van-nav-bar>
      <template #title><span class="assistant-nav-title"><AssistantAvatar />洗衣助手</span></template>
      <template v-if="userStore.ready && userStore.isLoggedIn" #right>
        <div class="assistant-nav-actions">
          <button type="button" aria-label="查看历史对话" @click="openHistory">
            <van-icon name="clock-o" aria-hidden="true" /><span>历史</span>
          </button>
        </div>
      </template>
    </van-nav-bar>
    <p v-if="error && !showHistory" class="notice error" role="alert">{{ error }}</p>
    <section v-if="loading && !status" class="card notice" role="status">正在连接助手…</section>
    <section v-else-if="!status" class="card notice"><p>助手暂时无法连接。</p><van-button size="small" @click="load">重新连接</van-button></section>
    <section v-else-if="!status.ready" class="card notice"><b>AI 助手还未开放</b><p>管理员配置完成后即可提问。现在可以直接在看板查看机器。</p><router-link to="/list">查看机器状态 →</router-link></section>
    <section v-else-if="!status.dormBuilding" class="card notice"><b>先选一下住宿楼</b><p>助手会只查询你所绑定住宿楼的机器。</p><router-link to="/settings">前往设置 →</router-link></section>

    <template v-if="userStore.ready && userStore.isLoggedIn">
      <section class="conversation" :class="{ 'conversation-welcome': showWelcome }" aria-label="与洗衣助手对话">
        <p v-if="contextInfo?.compressed" class="hint text-dim" role="status">较早的对话已自动压缩，近期问题保留原文；需要时请补充细节。</p>
        <div ref="messageList" class="messages" aria-live="polite" aria-relevant="additions text" :aria-busy="sending">
          <div v-if="showWelcome" class="assistant-welcome assistant-enter">
            <h1>{{ greeting }}</h1><p>{{ welcomeQuestion }}</p>
          </div>
          <article v-for="(message, index) in messages" :key="message.at + '-' + index" class="message" :class="message.role">
            <span v-if="message.role === 'assistant'" class="speaker"><AssistantAvatar />洗衣助手</span>
            <AssistantMarkdown v-if="message.role === 'assistant'" :text="message.content" />
            <p v-else>{{ message.content }}</p>
          </article>
          <template v-if="draftTurn || partialTurn">
            <article class="message user">
              <span class="speaker">你</span>
              <p v-if="(draftTurn || partialTurn).input">{{ (draftTurn || partialTurn).input }}</p>
              <p v-if="(draftTurn || partialTurn).hasPhoto" class="hint">已附一张照片</p>
            </article>
            <article class="message assistant" :class="{ pending: !draftTurn?.text && !partialTurn?.text }">
              <span class="speaker"><AssistantAvatar />洗衣助手<span v-if="partialTurn"> · {{ partialTurn.stopped ? '已停止' : '连接中断' }}，未保存</span><span v-else-if="draftTurn?.text"> · 正在生成</span></span>
              <AssistantMarkdown v-if="streamText || partialTurn?.text" :text="partialTurn?.text || streamText" />
              <p v-else>{{ draftTurn ? '正在查看并整理建议…' : '没有收到完整回答。' }}</p>
            </article>
          </template>
        </div>
        <form class="composer" @submit.prevent="send">
          <p v-if="refusal || suspended" class="safety-notice" role="alert">{{ refusal || '助手暂时停用，恢复时间：' + messageDate(status.blockedUntil) }}</p>
          <div class="composer-field">
            <label class="sr-only" for="assistant-input">向洗衣助手提问</label>
            <input v-if="photoAvailable" ref="cameraInput" type="file" hidden accept="image/*" capture="environment" @change="choosePhoto" />
            <input v-if="photoAvailable" ref="photoInput" type="file" hidden accept="image/*" @change="choosePhoto" />
            <aside v-if="attachment" class="photo-preview">
              <img :src="attachment" alt="待发送照片预览" />
              <span class="hint text-dim">发送时，照片会传给当前模型识别。</span>
              <button type="button" class="text-button" :disabled="sending" @click="removePhoto">移除照片</button>
            </aside>
            <textarea id="assistant-input" ref="inputEl" v-model="input" rows="1" maxlength="1000" :disabled="!canChat || sending" placeholder="问问洗衣助手…" @input="resizeInput" @keydown.ctrl.enter.prevent="send" @keydown.meta.enter.prevent="send" />
            <p v-if="photoError" class="composer-notice error" role="alert">{{ photoError }}</p>
            <p v-else-if="preparingPhoto" class="composer-notice text-dim" role="status">正在处理照片…</p>
            <p v-if="recording || transcribing" class="composer-notice text-dim" role="status">{{ recording ? '正在录音，最多 30 秒。' : '正在识别语音…' }}{{ voiceDescription }}</p>
            <p v-else-if="voiceError" class="composer-notice error" role="alert">{{ voiceError }}</p>
            <button v-if="photoAvailable" class="composer-icon composer-attach" type="button" aria-label="添加图片" title="添加图片" aria-haspopup="dialog" :disabled="!canChat || sending || preparingPhoto" @click="showAttachments = true">
              <van-icon name="plus" aria-hidden="true" />
            </button>
            <div class="composer-tools">
              <button v-if="voiceAvailable" class="composer-icon" type="button" :aria-label="recording ? '结束录音' : '语音输入'" :title="recording ? '结束录音' : '语音输入'" :disabled="!canChat || sending || transcribing" :aria-pressed="recording" @click="toggleVoice">
                <van-icon name="audio" aria-hidden="true" />
              </button>
              <button v-if="status?.deepThinkingAvailable" class="thinking-toggle" type="button" aria-label="深度思考" title="深度思考" :aria-pressed="deepThink" :disabled="!canChat || sending" @click="deepThink = !deepThink"><van-icon name="bulb-o" aria-hidden="true" /><span>深度思考</span></button>
              <button v-if="sending" class="composer-send" type="button" aria-label="停止生成" title="停止生成" @click="stopAnswer"><span aria-hidden="true" class="stop-symbol"></span></button>
              <button v-else class="composer-send" type="submit" aria-label="发送" title="发送" :disabled="!canSend"><van-icon name="arrow-up" aria-hidden="true" /></button>
            </div>
          </div>
        </form>
      </section>

      <van-popup v-model:show="showAttachments" position="bottom" round class="assistant-sheet">
        <section role="dialog" aria-label="添加图片" class="attachment-options">
          <div class="section-head"><h2>添加图片</h2><button type="button" class="text-button" @click="showAttachments = false">取消</button></div>
          <button type="button" @click="pickAttachment(cameraInput)"><van-icon name="photograph" aria-hidden="true" />拍照</button>
          <button type="button" @click="pickAttachment(photoInput)"><van-icon name="photo-o" aria-hidden="true" />从相册选择</button>
        </section>
      </van-popup>

      <van-popup v-model:show="showHistory" position="bottom" round class="assistant-sheet history-sheet">
        <section aria-label="历史对话">
          <div class="section-head"><h2>历史对话</h2><button type="button" class="text-button" @click="showHistory = false">关闭</button></div>
          <p v-if="error" class="notice error" role="alert">{{ error }}</p>
          <p class="hint text-dim">保留最近 14 天的聊天，最多 256 条。</p>
          <p v-if="resources.history.loading" role="status">正在读取历史对话…</p>
          <p v-else-if="resources.history.error" role="alert">{{ resources.history.error }} <button type="button" class="text-button" @click="loadResource('history', true)">重试</button></p>
          <p v-else-if="!savedMessages.length" class="hint text-dim">暂无历史对话。</p>
          <div v-else class="messages">
            <article v-for="(message, index) in savedMessages" :key="message.at + '-' + index" class="message" :class="message.role">
              <span class="speaker"><AssistantAvatar v-if="message.role === 'assistant'" />{{ message.role === 'user' ? '你' : '洗衣助手' }} · {{ messageDate(message.at) }}</span>
              <AssistantMarkdown v-if="message.role === 'assistant'" :text="message.content" />
              <p v-else>{{ message.content }}</p>
            </article>
          </div>
          <button v-if="savedMessages.length" type="button" class="text-button danger" :disabled="sending || clearing" @click="clearHistory">清空历史对话</button>
        </section>
      </van-popup>

    </template>
  </main>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { showConfirmDialog } from 'vant'
import { api, streamAssistantChat, transcribeAssistantAudio } from '../api'
import AssistantAvatar from '../components/AssistantAvatar.vue'
import AssistantMarkdown from '../components/AssistantMarkdown.vue'
import { useUserStore } from '../stores/user'
import { assistantData } from '../assistantData'
import { createAssistantMic, createAssistantSpeech } from '../assistantSpeech'
import { prepareAssistantPhoto } from '../assistantPhoto'
import assistantRecordingWorkletUrl from '../assistantRecordingWorklet.js?url&no-inline'
const userStore = useUserStore(), resources = assistantData.state
const status = ref(null), messages = ref([]), input = ref(''), error = ref('')
const deepThink = ref(false), refusal = ref('')
const loading = ref(false), sending = ref(false), clearing = ref(false), messageList = ref(null), inputEl = ref(null)
const contextInfo = ref(null)
const draftTurn = ref(null), partialTurn = ref(null)
const streamText = ref('')
const showHistory = ref(false), showAttachments = ref(false)
const recording = ref(false), transcribing = ref(false), voiceError = ref('')
const cameraInput = ref(null), photoInput = ref(null), attachment = ref(''), photoError = ref(''), preparingPhoto = ref(false)
const savedMessages = computed(() => resources.history.data?.messages || [])
let alive = true
let activeRequest = null
let voiceRequest = null
let activeMic = null
let deltaFrame = 0
let photoRevision = 0
let conversationId = crypto.randomUUID()
const sessionIdentity = { id: userStore.user?.id }
function currentSession() { return alive && userStore.ready && userStore.isLoggedIn && sessionIdentity.id === userStore.user?.id }
watch(() => [userStore.ready, userStore.isLoggedIn, userStore.user?.id], () => {
  if (currentSession()) return
  activeRequest?.abort(); activeRequest = null
  stopVoice()
  removePhoto()
  showHistory.value = false
  showAttachments.value = false
  resetStreamText()
  sending.value = false; draftTurn.value = null; partialTurn.value = null
  status.value = null; messages.value = []; input.value = ''; contextInfo.value = null; error.value = ''
}, { flush: 'sync' })
watch(() => userStore.token, () => {
  if (currentSession() && !resources.status.data && !resources.status.loading) void loadResource('status')
})
const hour = new Date().getHours()
const greeting = computed(() => {
  const nick = userStore.user?.nick?.trim()
  return nick ? `${nick}，你好！` : `${hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好'}！`
})
const welcomeQuestions = ['今天想问点啥？', '今天想聊点什么？', '今天有什么想法？', '有什么我可以帮忙的？']
const welcomeQuestion = welcomeQuestions[Math.floor(Math.random() * welcomeQuestions.length)]
const showWelcome = computed(() => !messages.value.length && !draftTurn.value && !partialTurn.value)
const clock = ref(Date.now())
let suspendTimer = null
const suspended = computed(() => Date.parse(status.value?.blockedUntil || '') > clock.value)
watch(() => status.value?.blockedUntil, (until) => {
  clearTimeout(suspendTimer)
  suspendTimer = null
  const ms = Date.parse(until || '') - Date.now()
  if (Number.isFinite(ms) && ms > 0 && ms <= 2147483647) {
    suspendTimer = setTimeout(() => { clock.value = Date.now() }, ms + 250)
  }
}, { immediate: true })
function resizeInput() {
  const el = inputEl.value
  if (!el || (typeof window.CSS?.supports === 'function' && window.CSS.supports('field-sizing', 'content'))) return
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, Math.round((window.innerHeight || 800) * 0.24)) + 'px'
}
watch(input, () => nextTick(resizeInput))
const canChat = computed(() => !!(userStore.ready && userStore.isLoggedIn && status.value?.ready && status.value?.dormBuilding && !suspended.value))
const voiceBusy = computed(() => recording.value || transcribing.value)
const photoAvailable = computed(() => status.value?.ready === true && status.value.imageInputReady !== false)
const canSend = computed(() => canChat.value && !voiceBusy.value && !preparingPhoto.value && !sending.value && !clearing.value && (input.value.trim().length > 0 || Boolean(attachment.value && photoAvailable.value)) && input.value.length <= 1000)
function showError(e, fallback) { if (currentSession()) error.value = e?.message || fallback }
function addVoiceText(text) {
  if (currentSession()) input.value = [input.value.trim(), text].filter(Boolean).join(' ').slice(0, 1000)
}
const browserSpeech = createAssistantSpeech(window, {
  onActive: value => { recording.value = value },
  onText: addVoiceText,
  onError: value => { if (currentSession()) voiceError.value = value },
})
const deepSeekMic = createAssistantMic(window, assistantRecordingWorkletUrl, {
  onActive: value => { recording.value = value },
  onAudio: recognizeAudio,
  onError: value => { if (currentSession()) voiceError.value = value },
})
const serverVoice = computed(() => status.value?.voiceRecognitionReady === true && deepSeekMic.supported)
const voiceAvailable = computed(() => serverVoice.value || browserSpeech.supported)
async function recognizeAudio(audio) {
  if (!currentSession()) return
  const controller = new AbortController()
  voiceRequest = controller
  transcribing.value = true
  try {
    const text = await transcribeAssistantAudio(audio, controller.signal)
    if (voiceRequest === controller) addVoiceText(text)
  } catch (problem) {
    if (voiceRequest === controller && currentSession()) voiceError.value = problem?.message || '语音识别失败，请重试。'
  } finally {
    if (voiceRequest === controller) {
      voiceRequest = null
      transcribing.value = false
    }
  }
}
function toggleVoice() {
  if (!currentSession() || !canChat.value || sending.value || transcribing.value) return
  if (recording.value) { activeMic?.stop(); return }
  voiceError.value = ''
  activeMic = serverVoice.value ? deepSeekMic : browserSpeech
  void activeMic.start()
}
const voiceDescription = computed(() => serverVoice.value
  ? '由 DeepSeek 转写，结果会填入输入框。'
  : '由浏览器语音服务转写，结果会填入输入框。')
function stopVoice() {
  activeMic?.abort()
  activeMic = null
  voiceRequest?.abort()
  voiceRequest = null
  transcribing.value = false
  voiceError.value = ''
}
function removePhoto() {
  photoRevision++
  attachment.value = ''
  photoError.value = ''
  preparingPhoto.value = false
}
function pickAttachment(field) {
  if (!canChat.value || sending.value || preparingPhoto.value) return
  showAttachments.value = false
  field?.click()
}
function resetStreamText() {
  if (deltaFrame) window.cancelAnimationFrame(deltaFrame)
  deltaFrame = 0
  streamText.value = ''
}
function renderStreamText() {
  if (deltaFrame) return
  const update = () => {
    deltaFrame = 0
    streamText.value = draftTurn.value?.text || ''
    scrollMessages({ follow: true })
  }
  // Several deltas can arrive in one network read; parse Markdown once per frame.
  if (typeof window.requestAnimationFrame === 'function') deltaFrame = window.requestAnimationFrame(update)
  else update()
}
async function choosePhoto(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file || !currentSession() || !canChat.value || !photoAvailable.value || sending.value) return
  const revision = ++photoRevision
  preparingPhoto.value = true
  photoError.value = ''
  try {
    const data = await prepareAssistantPhoto(file)
    if (revision === photoRevision && currentSession()) attachment.value = data
  } catch (problem) {
    if (revision === photoRevision && currentSession()) photoError.value = problem?.message || '照片无法读取，请重试。'
  } finally {
    if (revision === photoRevision) preparingPhoto.value = false
  }
}
async function scrollMessages({ follow = false } = {}) {
  const list = messageList.value
  if (follow && list && list.scrollHeight - list.scrollTop - list.clientHeight > 80) return
  await nextTick()
  if (messageList.value) messageList.value.scrollTop = messageList.value.scrollHeight
}
watch(() => resources.status.data, value => {
  if (!currentSession()) { status.value = null; return }
  if (value) status.value = value
}, { immediate: true, flush: 'sync' })
watch(() => resources.status.loading, value => { loading.value = value }, {immediate:true})
watch(() => resources.status.error, value => { error.value = value }, {immediate:true})
async function loadResource(key, force = false) {
  if (!currentSession()) return
  return assistantData.read(key, { force })
}
function load() {
  error.value = ''
  void loadResource('status', true)
}
function openHistory() {
  if (!currentSession()) return
  showHistory.value = true
  void loadResource('history', true)
}
function messageDate(at) { return new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) }
function publish(key, data) { if (currentSession()) assistantData.publish(key, data) }
async function send() {
  if (!currentSession() || !canSend.value) return
  const text = input.value.trim()
  const photoData = photoAvailable.value ? attachment.value : ''
  const controller = new AbortController()
  activeRequest = controller
  const ownsRequest = () => currentSession() && activeRequest === controller
  sending.value = true; error.value = ''; refusal.value = ''
  partialTurn.value = null
  resetStreamText()
  draftTurn.value = { input: text, text: '', hasPhoto: Boolean(photoData) }
  scrollMessages()
  try {
    const data = await streamAssistantChat({ input: text, conversationId, ...(status.value?.deepThinkingAvailable && deepThink.value ? { deepThink: true } : {}), ...(photoData ? { photoData } : {}) }, {
      signal: controller.signal,
      onDelta: delta => {
        if (!ownsRequest()) return
        draftTurn.value.text += delta
        renderStreamText()
      },
      onReset: () => { if (ownsRequest()) { draftTurn.value.text = ''; resetStreamText() } },
    })
    if (!ownsRequest()) return
    // A chat completion appends this submitted turn. The account-wide history
    // belongs only to the explicitly opened history sheet.
    const at = new Date().toISOString()
    messages.value = [...messages.value,
      { role: 'user', content: text || '已附一张照片', at },
      { role: 'assistant', content: data.reply, at },
    ].slice(-256)
    if (showHistory.value) void loadResource('history', true)
    contextInfo.value = data.context
    input.value = ''
    removePhoto()
    scrollMessages({ follow: true })
  } catch (problem) {
    if (!ownsRequest()) return
    const stopped = controller.signal.aborted
    const safetyFailure = ['assistant_refusal', 'assistant_suspended'].includes(problem?.code)
    if (safetyFailure) refusal.value = problem.message
    else if (draftTurn.value.text || stopped) {
      partialTurn.value = { ...draftTurn.value, stopped }
      scrollMessages({ follow: true })
    }
    if (!stopped && !safetyFailure) showError(problem, '提问失败，内容已保留')
    if (problem?.code !== 'rate_limit') void loadResource('status', true)
  } finally {
    if (ownsRequest()) { activeRequest = null; draftTurn.value = null; resetStreamText(); sending.value = false }
  }
}
function stopAnswer() { activeRequest?.abort() }
async function confirm(title, message) { try { await showConfirmDialog({ title, message }); return currentSession() } catch { return false } }
async function clearHistory() {
  if(!currentSession())return
  if (sending.value || clearing.value || !await confirm('清空对话？', '会删除当前账号保存的聊天记录，个人记忆单独管理。')) return
  clearing.value = true; error.value = ''
  try { await api('/api/assistant/history', { method: 'DELETE', retry: false }); if (currentSession()) { conversationId = crypto.randomUUID(); messages.value = []; partialTurn.value = null; contextInfo.value = null; publish('history',{messages:[]}) } }
  catch (e) { showError(e, '清空失败') }
  finally { if (currentSession()) clearing.value = false }
}
function stopVoiceWhenHidden() { if (document.hidden) stopVoice() }
onMounted(() => {
  void loadResource('status')
  document.addEventListener('visibilitychange', stopVoiceWhenHidden)
})
onUnmounted(() => {
  alive = false
  clearTimeout(suspendTimer)
  suspendTimer = null
  activeRequest?.abort()
  activeRequest = null
  resetStreamText()
  stopVoice()
  removePhoto()
  document.removeEventListener('visibilitychange', stopVoiceWhenHidden)
})
</script>

<style scoped>
.safety-notice{margin:10px 0;padding:10px 12px;border:1px solid #dc2626;border-radius:10px;color:var(--danger,#dc2626);background:rgba(220,38,38,.09);overflow-wrap:anywhere}
.assistant-page{max-width:840px;margin:0 auto}.assistant-page .card{margin:12px;padding:18px}.notice{font-size:13px;line-height:1.8}.notice p{margin:8px 0}.notice a{color:#7dd3fc}.notice.error{margin:12px;padding:12px;border:1px solid rgba(248,113,113,.25);border-radius:10px;overflow-wrap:anywhere}.error{color:#fca5a5}.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.section-head h2{font-size:15px;margin:0}.hint{font-size:11px;line-height:1.8}.text-button{border:0;background:transparent;color:#7dd3fc;cursor:pointer;font:inherit;font-size:12px;padding:6px 2px;min-height:32px}.text-button:disabled{opacity:.4;cursor:default}.text-button.danger{color:#fca5a5}.assistant-page input:not([type=checkbox]),.assistant-page textarea,.assistant-page select{box-sizing:border-box;display:block;width:100%;max-width:100%;min-width:0;padding:10px;background:var(--bg,#0b1526);color:var(--text,#e8f0fb);border:1px solid var(--border,#334155);border-radius:9px;font:inherit;font-size:14px;line-height:1.7;resize:vertical}.assistant-page input:focus-visible,.assistant-page select:focus-visible,.assistant-page textarea:focus-visible,.assistant-page button:focus-visible{outline:2px solid #60a5fa;outline-offset:2px}.assistant-page textarea:disabled{opacity:.5}.messages{max-height:min(60vh,620px);overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:4px 0 12px;display:flex;flex-direction:column;gap:14px}.message{max-width:91%;border-radius:12px;padding:12px 14px;background:rgba(148,163,184,.08);box-sizing:border-box;overflow-wrap:anywhere}.message.user{align-self:flex-end;background:rgba(59,130,246,.15)}.speaker{font-size:10px;color:var(--text-dim,#94a3b8)}.message p{font-size:14px;line-height:1.85;white-space:pre-wrap;margin:5px 0 0}.pending p{color:var(--text-dim,#94a3b8);font-size:12px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}@media(max-width:400px){.assistant-page .card{margin:10px;padding:14px}.message{max-width:96%}.composer .hint{font-size:10px}}
.assistant-enter{animation:assistant-appear .36s cubic-bezier(.2,.75,.2,1) both}
@keyframes assistant-appear{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
@media(prefers-reduced-motion:reduce){.assistant-enter{animation:none}}
.assistant-sheet {
  max-height: 75vh;
  max-height: 75dvh;
  padding: 18px max(16px, calc((100% - 750px) / 2)) calc(16px + env(safe-area-inset-bottom));
  overflow: auto;
  overscroll-behavior: contain;
}

.history-sheet .messages { max-height: 48dvh; }

:global(.app-root:has(> .assistant-page)) {
  height: 100vh;
  height: 100dvh;
  min-height: 0;
  padding-bottom: calc(var(--van-tabbar-height, 50px) + env(safe-area-inset-bottom, 0px));
}
.assistant-page {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-height: 0;
  padding-bottom: 0;
}
.assistant-page > :not(.conversation) { flex: none; }
.assistant-nav-title { display: inline-flex; align-items: center; gap: 8px; }
.assistant-nav-actions { display: flex; align-items: center; gap: 2px; }
.assistant-nav-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 36px;
  min-height: 44px;
  padding: 0 6px;
  gap: 4px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
}
.assistant-nav-actions .van-icon {
  color: var(--text-dim);
  font-size: 17px;
}
.assistant-nav-actions button:hover { background: var(--van-active-color); }

.conversation {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding-inline: clamp(12px, 3vw, 24px);
}
.conversation-welcome {
  background: radial-gradient(ellipse 96% 74% at 50% 112%, color-mix(in srgb, var(--primary) 23%, transparent), transparent 73%);
}
.conversation > .messages {
  flex: 1;
  min-height: 0;
  max-height: none;
  padding: 8px 2px;
}
.conversation > .messages > * { flex-shrink: 0; }
.conversation > .hint { margin: 4px 2px; }
.assistant-welcome {
  max-inline-size: 100%;
  margin: auto;
  padding: 14px 12px;
  color: var(--text);
  text-align: center;
  overflow-wrap: anywhere;
}
.assistant-welcome h1, .assistant-welcome p {
  margin: 0;
  font-size: clamp(27px, 5.4vw, 45px);
  font-weight: 500;
  line-height: 1.42;
  letter-spacing: -.025em;
  text-wrap: balance;
}
.assistant-welcome p { color: var(--text-dim); }
.message.assistant { max-width: 100%; padding-inline: 4px; background: transparent; }
.message.assistant .speaker {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 7px;
  font-size: 13px;
  font-weight: 650;
  line-height: 1.4;
  color: var(--text);
}
.message.assistant .speaker > span:not(.assistant-avatar) { color: var(--text-dim); font-size: 11px; font-weight: 400; }
.message.assistant > .assistant-markdown { margin-block-start: 9px; }
.message.user > p { margin-top: 0; }

.composer {
  flex: none;
  margin-block: 0 8px;
  padding: 0;
  border: 0;
}
.composer > .composer-field {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: end;
  margin: 0;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 28px;
  background: var(--bg-elev);
}
.composer-field:focus-within { border-color: var(--primary); }
.composer-field input[hidden] { display: none; }
.composer-field #assistant-input {
  display: block;
  grid-column: 2;
  min-height: 44px;
  max-height: 24dvh;
  padding: 9px 5px;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  font-size: 16px;
  line-height: 1.5;
  resize: none;
  field-sizing: content;
}
.composer-field .photo-preview, .composer-field .composer-notice { grid-column: 1 / -1; order: -1; }
.composer-attach { grid-column: 1; order: -1; }
.composer-field:not(:has(.composer-attach)) #assistant-input { grid-column: 1 / 3; padding-inline-start: 12px; }
.composer-notice { margin: 4px 10px 6px; font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
.composer > .safety-notice { margin: 4px 0 6px; font-size: 13px; }
.composer-tools {
  display: flex;
  grid-column: 3;
  align-items: center;
  gap: 3px;
  min-width: 0;
}
.composer-field button:not(.text-button) {
  flex-shrink: 0;
  min-height: 44px;
  display: inline-grid;
  place-items: center;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  font: inherit;
}
.composer-field button:not(.text-button):disabled { cursor: default; opacity: .44; }
.composer-field button:not(.text-button):not(:disabled):hover { background: var(--van-active-color); }
.composer-icon { width: 44px; }
.composer-field .van-icon { width: 20px; height: 20px; font-size: 20px; }
.composer-tools .thinking-toggle { display: inline-flex; justify-content: center; gap: 4px; padding-inline: 10px; font-size: 12px; white-space: nowrap; }
.composer-tools [aria-pressed='true'] { color: #a9cfff; background: rgba(59,130,246,.16); }
.composer-tools .composer-send {
  width: 44px;
  margin-inline-start: auto;
  background: #2563eb;
  color: #fff;
}
.composer-field .composer-send:not(:disabled):hover { background: #1d4ed8; }
@media (max-width: 460px) {
  .composer-tools .thinking-toggle { width: 44px; padding: 0; }
  .thinking-toggle > span { display: none; }
}
@media (max-width: 330px) {
  .composer-field #assistant-input, .composer-field:not(:has(.composer-attach)) #assistant-input { grid-column: 1 / -1; grid-row: auto; order: -1; padding-inline-start: 12px; }
  .composer-field .composer-attach { order: 0; }
}
.stop-symbol { width: 12px; height: 12px; border-radius: 3px; background: currentColor; }
.photo-preview { display: flex; align-items: center; gap: 8px; margin: 4px 6px; }
.photo-preview .hint { flex: 1; min-width: 0; line-height: 1.4; }
.photo-preview img { flex: none; width: 48px; height: 48px; object-fit: cover; border-radius: 10px; border: 1px solid var(--border); }
.photo-preview button { flex: none; }
.attachment-options { display: grid; gap: 8px; }
.attachment-options > button {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 48px;
  padding: 10px 14px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-card);
  color: var(--text);
  cursor: pointer;
  font: inherit;
  text-align: start;
}
.attachment-options .van-icon { font-size: 19px; }
</style>
