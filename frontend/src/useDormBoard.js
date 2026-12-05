import { ref, shallowRef, watch, onMounted, onUnmounted } from 'vue'
import { loadBoard } from './boardQuery'

// 楼栋切换即清空旧视图；迟到响应只可写回发起时的楼栋。
export function useDormBoard(dorm) {
  const sourceBoard = shallowRef(null)
  const error = ref('')
  const refreshing = ref(false)
  const now = ref(Date.now())
  const pending = new Map()
  let disposed = false
  let timer, clock
  let unsubscribe
  let failures = 0
  async function load(force = false) {
    const code = dorm.code
    if (!code || disposed) return
    if (pending.has(code)) return pending.get(code)
    refreshing.value = true
    const job = (async () => {
      try {
        const data = await loadBoard({ dorm: code, force })
        if (disposed || dorm.code !== code) return
        sourceBoard.value = data.board
        now.value = Date.now()
        error.value = ''
        failures = 0
      } catch (e) {
        if (!disposed && dorm.code === code) { error.value = e?.message || '暂时无法刷新'; failures++ }
      } finally { if (dorm.code === code) refreshing.value = false }
    })()
    pending.set(code, job)
    try { return await job } finally { pending.delete(code) }
  }
  function stop() { clearTimeout(timer); clearInterval(clock) }
  function schedule() {
    clearTimeout(timer)
    if (disposed || document.hidden) return
    timer = setTimeout(async () => { await load(); schedule() }, Math.min(120000, 30000 * 2 ** Math.min(failures, 2)) + Math.random() * 1500)
  }
  function onVisibility() {
    stop()
    if (!document.hidden) { load(true); startClock() }
  }
  function onResume() { if (!document.hidden) { load(true); schedule() } }
  function onPageShow(event) { if (event.persisted) onResume() }
  function startClock() {
    clearInterval(clock)
    if (document.hidden) return
    now.value = Date.now()
    clock = setInterval(() => { now.value = Date.now() }, 5000)
    schedule()
  }
  watch(() => dorm.code, (code) => {
    sourceBoard.value = code ? loadBoard.peek(code)?.board || null : null
    error.value = ''; failures = 0
    refreshing.value = Boolean(code && pending.has(code))
    if (code) load()
  }, { immediate: true, flush: 'sync' })
  onMounted(() => { startClock(); unsubscribe = loadBoard.onInvalidate(onResume); document.addEventListener('visibilitychange', onVisibility); window.addEventListener('online', onResume); window.addEventListener('pageshow', onPageShow) })
  onUnmounted(() => { disposed = true; stop(); unsubscribe?.(); document.removeEventListener('visibilitychange', onVisibility); window.removeEventListener('online', onResume); window.removeEventListener('pageshow', onPageShow) })
  return { sourceBoard, error, refreshing, now, load }
}
