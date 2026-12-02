<template>
  <details class="mcp-settings" @toggle="onMcpToggle">
    <summary>连接个人只读 MCP</summary>
    <p class="mcp-hint text-dim">在客户端选择 Streamable HTTP，服务器地址填入下方网址，Bearer Token 填入这里生成的专用令牌。</p>
    <div class="mcp-endpoint">
      <code>{{ mcpUrl }}</code><button type="button" class="text-button" @click="copy(mcpUrl)">复制地址</button>
    </div>
    <p v-if="mcpLoading" class="mcp-hint text-dim" role="status">正在读取令牌状态…</p>
    <p v-if="mcpError" class="mcp-error" role="alert">{{ mcpError }} <button v-if="!mcpTokenState" type="button" class="text-button" @click="loadMcpTokenState">重试</button></p>
    <template v-if="mcpTokenState">
      <p class="mcp-hint text-dim">{{ mcpTokenState.issued ? `已生成令牌，剩余 ${mcpTokenState.resetsRemaining} 次重置` : '尚未生成令牌' }}</p>
      <van-button size="small" :loading="mcpWriting" :disabled="mcpWriting || mcpTokenState.issued && mcpTokenState.resetsRemaining <= 0" @click="issueMcpToken">
        {{ mcpTokenState.issued ? '重置令牌' : '生成令牌' }}
      </van-button>
    </template>
    <div v-if="mcpToken" class="mcp-token">
      <p class="mcp-hint text-dim" role="status">令牌只展示这一次，请复制保存。</p>
      <code aria-label="新生成的 MCP 令牌">{{ mcpToken }}</code>
      <button type="button" class="text-button" @click="copy(mcpToken)">复制令牌</button>
    </div>
  </details>
</template>

<script setup>
import { computed, onUnmounted, ref, watch } from 'vue'
import { showConfirmDialog, showToast } from 'vant'
import { api, BASE } from '../api'
import { useUserStore } from '../stores/user'

const userStore = useUserStore()
const owner = userStore.user?.id
const credential = userStore.token
const mcpTokenState = ref(null), mcpToken = ref(''), mcpLoading = ref(false), mcpWriting = ref(false), mcpError = ref('')
let alive = true
let mcpOpen = false
let mcpRevision = 0

function currentSession() {
  return alive && userStore.ready && userStore.isLoggedIn && owner === userStore.user?.id && credential === userStore.token
}
watch(() => [userStore.ready, userStore.user?.id, userStore.token], () => {
  if (!currentSession()) resetMcpPanel()
}, { flush: 'sync' })
onUnmounted(() => { alive = false; resetMcpPanel() })

const mcpUrl = computed(() => new URL((BASE || '') + '/api/mcp', window.location.origin).href)
const mcpPath = '/api/assistant/mcp-token'
const mcpState = data => ({ issued: data?.issued === true, resetsRemaining: Math.max(0, Number(data?.resetsRemaining) || 0) })
function resetMcpPanel() {
  mcpRevision++
  mcpOpen = false
  mcpToken.value = ''
  mcpTokenState.value = null
  mcpLoading.value = false
  mcpWriting.value = false
  mcpError.value = ''
}
function onMcpToggle(event) {
  if (!event.currentTarget.open) { resetMcpPanel(); return }
  mcpOpen = true
  void loadMcpTokenState()
}
async function loadMcpTokenState() {
  if (!currentSession() || !mcpOpen || mcpLoading.value || mcpWriting.value) return
  const revision = mcpRevision
  mcpLoading.value = true
  mcpError.value = ''
  try {
    const data = await api(mcpPath, { silent: true })
    if (currentSession() && mcpRevision === revision) mcpTokenState.value = mcpState(data)
  } catch (problem) {
    if (currentSession() && mcpRevision === revision) mcpError.value = problem?.message || '暂时无法读取令牌状态，请重试。'
  } finally {
    if (mcpRevision === revision) mcpLoading.value = false
  }
}
async function issueMcpToken() {
  if (!currentSession() || !mcpOpen || mcpLoading.value || mcpWriting.value || !mcpTokenState.value) return
  const current = mcpTokenState.value
  if (current.issued && current.resetsRemaining <= 0) return
  const revision = mcpRevision
  mcpWriting.value = true
  mcpError.value = ''
  try {
    if (current.issued && !await confirm('重置 MCP 令牌？', '旧令牌会立即失效。请将新令牌填入你的 MCP 客户端。')) return
    if (!currentSession() || mcpRevision !== revision) return
    const data = await api(mcpPath, { method: 'POST', retry: false, silent: true })
    if (!currentSession() || mcpRevision !== revision) return
    if (typeof data?.token !== 'string' || !data.token) throw new Error('未收到新令牌，请重试。')
    mcpTokenState.value = mcpState(data)
    mcpToken.value = data.token
  } catch (problem) {
    if (currentSession() && mcpRevision === revision) mcpError.value = problem?.message || '暂时无法生成令牌，请重试。'
  } finally {
    if (mcpRevision === revision) mcpWriting.value = false
  }
}
async function confirm(title, message) {
  try { await showConfirmDialog({ title, message }); return currentSession() } catch { return false }
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); if (currentSession()) showToast('已复制') }
  catch { if (currentSession()) showToast('当前浏览器无法自动复制，请长按文字复制。') }
}
</script>

<style scoped>
.mcp-settings { padding: 11px 16px 11px; border-block-start: 1px solid var(--border); background: var(--bg-card); }
.mcp-settings summary { padding-block: 3px; color: var(--text); cursor: pointer; font-size: 14px; line-height: 24px; }
.mcp-settings code { display: block; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; color: var(--text); }
.mcp-hint, .mcp-error { margin: 8px 0; font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.mcp-error { color: #fca5a5; }
.text-button { min-height: 32px; border: 0; padding: 4px 2px; color: var(--primary); background: transparent; font: inherit; font-size: 12px; cursor: pointer; }
.mcp-endpoint { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.mcp-endpoint button { flex: none; }
.mcp-token {
  margin-top: 12px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-elev);
}
.mcp-token p { margin-block: 2px 6px; }
.mcp-token code { overflow-wrap: anywhere; user-select: all; }
</style>
