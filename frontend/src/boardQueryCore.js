// 可注入请求实现，浏览器与 node:test 共用相同的缓存/并发规则。
export function createBoardQuery(request, { readDirect, ttlMs = 5000, cooldownMs = 5000, now = Date.now } = {}) {
  const entries = new Map()
  const invalidationListeners = new Set()
  function loadBoard({ force = false, dorm = '' } = {}) {
    if (dorm && !/^[a-z][a-z0-9_-]{0,31}$/.test(dorm)) return Promise.reject(new Error('请选择有效的住宿楼'))
    if (!entries.has(dorm)) entries.set(dorm, { cached: null, cachedAt: 0, inflight: null, retryAt: 0, lastError: null, revision: 0 })
    const entry = entries.get(dorm)
    if (entry.inflight) return entry.inflight
    if (!force && entry.cached && now() - entry.cachedAt < ttlMs) return Promise.resolve(entry.cached)
    if (!force && entry.lastError && now() < entry.retryAt) return Promise.reject(entry.lastError)
    const revision = entry.revision
    const invalidated = entry.cachedAt === -Infinity
    const job = Promise.resolve().then(async () => {
      // A task write changes the availability projection before a device mirror catches up.
      const direct = dorm && readDirect && !invalidated ? await readDirect(dorm) : null
      const previous = Date.parse(entry.cached?.board?.updatedAt || '')
      const isCurrent = data => data && !(Date.parse(data.board.updatedAt) < previous)
      if (isCurrent(direct) && !direct.freshness?.layoutOnly) return direct
      try {
        return await request('/api/machines' + (dorm ? '?dorm=' + dorm : ''), { auth: false, headers: { 'Cache-Control': 'no-cache' } })
      } catch (error) {
        // A cold request can reach EdgeOne before the site discovers CloudBase.
        if (!dorm || !readDirect || ![0, 500, 502, 503, 504].includes(error?.status)) throw error
        const fallback = direct || await readDirect(dorm, { waitForDiscovery: true })
        if (!isCurrent(fallback)) throw error
        if (!fallback.freshness?.layoutOnly) return fallback
        const cached = entry.cached?.board?.freshness
        const cacheAge = cached?.ageSeconds * 1000 + Math.max(0, now() - cached?.receivedAt)
        if (error.status === 503 && !(cached?.stale === false && cached.syncFailed === false && cacheAge < 75_000)) return fallback
        throw error
      }
    }).then((data) => {
      if (revision !== entry.revision) return loadBoard({ dorm })
      if (!Array.isArray(data?.board?.floors)) throw new Error('看板数据格式异常，请稍后重试')
      if (dorm && data.board.dormBuilding !== dorm) throw new Error('楼栋数据不匹配，请刷新重试')
      const previous = Date.parse(entry.cached?.board?.updatedAt || '')
      const incoming = Date.parse(data.board.updatedAt || '')
      // Requests can finish out of order. Keep the newest device snapshot.
      if (Number.isFinite(previous) && Number.isFinite(incoming) && incoming < previous) return entry.cached
      entry.cached = { ...data, board: { ...data.board, slotMapping: data.mapping || {}, freshness: data.freshness ? { ...data.freshness, receivedAt: now() } : null } }
      entry.cachedAt = now()
      entry.lastError = null
      entry.retryAt = 0
      return entry.cached
    }).catch((error) => {
      if (revision !== entry.revision) return loadBoard({ dorm })
      entry.lastError = error
      entry.retryAt = now() + cooldownMs
      throw error
    }).finally(() => { if (entry.inflight === job) entry.inflight = null })
    entry.inflight = job
    return job
  }
  loadBoard.peek = (dorm) => entries.get(dorm)?.cached || null
  loadBoard.invalidate = () => {
    for (const entry of entries.values()) {
      entry.revision++
      entry.cachedAt = -Infinity
      entry.inflight = null
      entry.lastError = null
    }
    for (const listener of invalidationListeners) listener()
  }
  loadBoard.onInvalidate = (listener) => {
    invalidationListeners.add(listener)
    return () => invalidationListeners.delete(listener)
  }
  return loadBoard
}

// Use server-reported age plus local elapsed time, not the phone's wall clock.
export function boardAgeMinutes(board, now = Date.now()) {
  const freshness = board?.freshness
  if (freshness && Number.isFinite(freshness.ageSeconds) && Number.isFinite(freshness.receivedAt)) {
    return Math.max(0, Math.floor((freshness.ageSeconds * 1000 + Math.max(0, now - freshness.receivedAt)) / 60000))
  }
  const updated = Date.parse(board?.updatedAt || '')
  return Number.isFinite(updated) ? Math.max(0, Math.floor((now - updated) / 60000)) : 0
}

export function formatStaleAge(minutes) {
  const m = Math.max(0, Math.floor(Number(minutes) || 0))
  if (m < 60) return `${m} 分钟`
  if (m < 1440) {
    const hours = Math.floor(m / 60)
    const rem = m % 60
    return rem ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`
  }
  const days = Math.floor(m / 1440)
  const hours = Math.floor((m % 1440) / 60)
  return hours ? `${days} 天 ${hours} 小时` : `${days} 天`
}
