import { publicBoardReadUrl } from '../../packages/core/public-board-url.js'
import { readStreamBytes } from '../../packages/core/stream-bytes.js'

const STORAGE_KEY = 'ws_public_board_read'
const CONFIG_TTL_MS = 30 * 60_000
const BOARD_MAX_AGE_MS = 75_000
const BOARD_MAX_BYTES = 2 * 1024 * 1024
const RETRY_DELAY_MS = 5_000

function cachedEndpoint(getStorage, now) {
  try {
    const saved = JSON.parse(getStorage()?.getItem(STORAGE_KEY) || 'null')
    const elapsed = now() - saved?.savedAt
    if (Number.isFinite(saved?.savedAt) && elapsed >= 0 && elapsed < CONFIG_TTL_MS) return publicBoardReadUrl(saved.url)
  } catch { /* Storage may be unavailable in embedded browsers. */ }
  return ''
}

function usableBoard(data, dorm) {
  const { board, freshness } = data || {}
  if (board?.dormBuilding !== dorm || !Array.isArray(board.floors) ||
      !board.floors.every(floor => Array.isArray(floor?.machines) && floor.machines.every(machine => machine?.dormBuilding === dorm)) ||
      board.floors.reduce((count, floor) => count + floor.machines.length, 0) !== board.total ||
      typeof freshness?.stale !== 'boolean' || typeof freshness.syncFailed !== 'boolean' || freshness.updatedAt !== board.updatedAt ||
      typeof freshness.updatedAt !== 'string' || typeof freshness.serverNow !== 'string') return null

  // Compare timestamps from the same service clock, independent of device clock skew.
  const age = Date.parse(freshness.serverNow) - Date.parse(freshness.updatedAt)
  if (!(age >= 0 && age <= BOARD_MAX_AGE_MS) || freshness.ageSeconds !== Math.floor(age / 1000)) return null
  if (!freshness.stale && !freshness.syncFailed) return data
  if (!board.total) return null

  // Keep the room layout without a countdown or a device/registration status.
  const floors = board.floors.map(({ code, name, machines }) => ({ code, name, machines: machines.map(machine => {
    const { id, name, displayName, originalName, remarkName, kind, floorCode, slot, dormBuilding } = machine
    return { id, name, displayName, originalName, remarkName, kind, floorCode, slot, dormBuilding,
      state: 'unknown', layoutOnly: true, health: { stale: true } }
  }) }))
  return {
    board: { dormBuilding: dorm, buildingName: board.buildingName, updatedAt: board.updatedAt, floors,
      total: board.total, idle: 0, occupied: 0, faulty: 0, unknown: board.total },
    mapping: data.mapping,
    freshness: { ...freshness, layoutOnly: true, stale: true },
  }
}

export function createPublicBoardReader({
  fetchImpl = (...args) => globalThis.fetch(...args),
  getStorage = () => typeof window !== 'undefined' ? window.localStorage : undefined,
  timeoutMs = 1250,
  now = Date.now,
} = {}) {
  let endpoint = cachedEndpoint(getStorage, now)
  let retryAt = 0, revision = 0
  let discovery

  function configure(value) {
    const next = publicBoardReadUrl(value)
    if (next !== endpoint) {
      endpoint = next
      retryAt = 0
      revision++
    }
    try {
      const storage = getStorage()
      if (next) storage?.setItem(STORAGE_KEY, JSON.stringify({ url: next, savedAt: now() }))
      else storage?.removeItem(STORAGE_KEY)
    } catch { /* The current tab can use the discovered endpoint without storage. */ }
  }

  function discover(request) {
    const pending = Promise.resolve(request).then(value => {
      if (discovery === pending) configure(value)
    }).catch(() => {}).finally(() => {
      if (discovery === pending) discovery = null
    })
    discovery = pending
  }

  async function read(dorm, { waitForDiscovery = false } = {}) {
    if (waitForDiscovery && !endpoint && discovery) {
      let timer
      try { await Promise.race([discovery, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) })]) }
      finally { clearTimeout(timer) }
    }
    if (!endpoint || now() < retryAt || !/^[a-z][a-z0-9_-]{0,31}$/.test(dorm)) return null
    const url = `${endpoint}?route=machines&dorm=${dorm}`
    const current = revision
    const controller = new AbortController()
    const backOff = () => { if (current === revision) retryAt = now() + RETRY_DELAY_MS }
    let timer
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        controller.abort()
        backOff()
        resolve(null)
      }, timeoutMs)
    })

    async function request() {
      let response
      try {
        response = await fetchImpl(url, {
          method: 'GET', mode: 'cors', credentials: 'omit', cache: 'no-store',
          redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal,
        })
      } catch {
        if (!controller.signal.aborted) backOff()
        return null
      }

      if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('Content-Type') || '')) {
        controller.abort()
        return null
      }
      const bytes = await readStreamBytes(response.body, BOARD_MAX_BYTES)
      const data = bytes?.length ? JSON.parse(new TextDecoder().decode(bytes)) : null
      return usableBoard(data, dorm)
    }

    try {
      const data = await Promise.race([request(), deadline])
      return current === revision && !controller.signal.aborted ? data : null
    } catch { return null }
    finally { clearTimeout(timer) }
  }

  return { configure, discover, read }
}

export const publicBoardReader = createPublicBoardReader()
