<template>
  <details class="memory-settings" @toggle="togglePanel">
    <summary>个人记忆</summary>
    <p class="memory-hint">开启后，助手可以使用你保存的备注及近 14 天的常用洗衣时间。</p>
    <p v-if="loading && !memory" class="memory-hint" role="status">正在读取个人记忆…</p>
    <p v-if="error" class="memory-error" role="alert">{{ error }} <button v-if="!memory" type="button" class="text-button" @click="load">重试</button></p>
    <template v-if="memory">
      <label class="memory-toggle"><span>{{ memory.enabled ? '已开启' : '已关闭' }}</span><input type="checkbox" :checked="memory.enabled" :disabled="saving" @change="save({ enabled: $event.target.checked }, $event.target)" /></label>
      <p v-if="memory.enabled" class="memory-hint">{{ habitText }}</p>
      <form @submit.prevent="save({ note })">
        <label for="assistant-memory-note">我希望助手记住</label>
        <textarea id="assistant-memory-note" v-model="note" maxlength="500" rows="3" placeholder="例如：周二晚上有空，尽量使用冷水。" :disabled="saving" />
        <div class="memory-actions"><span class="memory-hint">{{ note.length }} / 500</span><van-button native-type="submit" size="small" :loading="saving" :disabled="saving || note === memory.note">保存备注</van-button></div>
      </form>
      <button type="button" class="text-button danger" :disabled="saving" @click="clear">清空并关闭记忆</button>
    </template>
  </details>
</template>

<script setup>
import { computed, onUnmounted, ref } from 'vue'
import { showConfirmDialog } from 'vant'
import { api } from '../api'
import { useUserStore } from '../stores/user'

const path = '/api/assistant/memory'
const userStore = useUserStore()
const owner = userStore.user?.id
const credential = userStore.token
const memory = ref(null), note = ref(''), loading = ref(false), saving = ref(false), error = ref('')
let alive = true
onUnmounted(() => { alive = false })
const current = () => alive && userStore.ready && userStore.isLoggedIn && owner === userStore.user?.id && credential === userStore.token
const habitText = computed(() => memory.value?.habits?.count
  ? `常用时段（北京时间）：${memory.value.habits.commonHours.map(hour => String(hour).padStart(2, '0') + ':00').join('、')}，来自近 14 天的 ${memory.value.habits.count} 次登记。`
  : '登记记录积累后，会显示常用洗衣时段。')

function apply(data, updateDraft = true) {
  memory.value = { ...data, note: typeof data?.note === 'string' ? data.note : '' }
  if (updateDraft) note.value = memory.value.note
}
function togglePanel(event) {
  if (event.currentTarget.open && !memory.value) void load()
}
async function load() {
  if (!current() || loading.value) return
  loading.value = true
  error.value = ''
  try {
    const data = await api(path, { silent: true })
    if (current()) apply(data)
  } catch (problem) {
    if (current()) error.value = problem?.message || '暂时无法读取个人记忆，请重试。'
  } finally { loading.value = false }
}
async function save(body, checkbox) {
  if (!current() || saving.value) return
  saving.value = true
  error.value = ''
  try {
    const data = await api(path, { method: 'PATCH', body, retry: false, silent: true })
    if (current()) apply(data, Object.hasOwn(body, 'note'))
    if (checkbox && current()) checkbox.checked = memory.value.enabled
  } catch (problem) {
    if (current()) {
      if (checkbox) checkbox.checked = memory.value.enabled
      error.value = problem?.message || '暂时无法保存个人记忆，请重试。'
    }
  } finally { saving.value = false }
}
async function clear() {
  if (!current() || saving.value) return
  saving.value = true
  error.value = ''
  try {
    const confirmed = await showConfirmDialog({ title: '清空个人记忆？', message: '将删除备注并关闭记忆。再次开启后，只根据新的登记生成常用时段。' }).then(() => true, () => false)
    if (!confirmed) return
    if (!current()) return
    const data = await api(path, { method: 'DELETE', retry: false, silent: true })
    if (current()) apply(data)
  } catch (problem) {
    if (current()) error.value = problem?.message || '暂时无法清空个人记忆，请重试。'
  } finally { saving.value = false }
}
</script>

<style scoped>
.memory-settings { padding: 11px 16px; border-block-start: 1px solid var(--border); background: var(--bg-card); }
summary { padding-block: 3px; color: var(--text); cursor: pointer; font-size: 14px; line-height: 24px; }
.memory-hint, .memory-error { margin: 8px 0; color: var(--text-dim); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.memory-error, .text-button.danger { color: #fca5a5; }
.memory-toggle, .memory-actions { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.memory-toggle { margin: 10px 0; color: var(--text); font-size: 13px; }
.memory-toggle input { width: 20px; height: 20px; accent-color: var(--primary); }
form { display: grid; gap: 6px; color: var(--text); font-size: 13px; }
textarea { display: block; width: 100%; padding: 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); font: inherit; resize: vertical; }
.text-button { min-height: 32px; padding: 4px 2px; border: 0; color: var(--primary); background: transparent; font: inherit; font-size: 12px; cursor: pointer; }
</style>
