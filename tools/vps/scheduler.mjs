// Session-level lock stays held while business queries use other pool
// connections. PostgreSQL releases it if the scheduler process disconnects.
const lock = 'SELECT pg_catalog.pg_try_advisory_lock(952275833, 1) AS acquired'
const unlock = 'SELECT pg_catalog.pg_advisory_unlock(952275833, 1)'

function makeTimeoutError(code = 'scheduled_sync_timeout') {
  const error = new Error(code)
  error.code = code
  return error
}

export async function runExclusively(database, job, { timeoutMs = 0, unlockTimeoutMs = 5000 } = {}) {
  let client = null
  let acquired = false
  let broken
  let released = false
  let timedOut = false
  let timer
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null

  const connectionError = error => { broken = error }
  const releaseClient = error => {
    if (released || !client) return
    released = true
    client.removeListener?.('error', connectionError)
    try { client.release(error ?? broken) } catch { /* Pool may have already dropped the client. */ }
  }

  const timeoutPromise = timeoutMs > 0
    ? new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          const error = makeTimeoutError('scheduled_sync_timeout')
          broken ||= error
          controller?.abort(error)
          // Destroy the lock-holding connection immediately so PostgreSQL drops
          // the session advisory lock and subsequent ticks can recover.
          releaseClient(broken)
          reject(error)
        }, timeoutMs)
        timer.unref?.()
      })
    : null

  const race = promise => {
    if (!timeoutPromise) return promise
    promise.catch(() => {})
    return Promise.race([promise, timeoutPromise])
  }

  try {
    const connectPromise = Promise.resolve().then(() => database.connect())
    if (timeoutPromise) {
      connectPromise.then(lateClient => {
        if (timedOut && lateClient) {
          try { lateClient.release(broken || makeTimeoutError('scheduled_sync_timeout')) } catch { /* ignore */ }
        }
      }).catch(() => {})
    }
    client = await race(connectPromise)
    if (timedOut) return { acquired: false, timedOut: true }
    client.on?.('error', connectionError)
    let lockRows
    try {
      const result = await race(Promise.resolve().then(() => client.query(lock)))
      lockRows = result?.rows
    } catch (error) {
      // If acquiring the lock fails or times out after the server granted it,
      // destroy the connection instead of returning a locked session to the pool.
      broken ||= error
      throw error
    }
    acquired = lockRows?.[0]?.acquired === true
    if (acquired) await race(Promise.resolve().then(() => job(controller?.signal)))
    return { acquired, timedOut: false }
  } finally {
    clearTimeout(timer)
    if (acquired && !broken && !timedOut && !released) {
      let unlockTimer
      try {
        const unlockPromise = Promise.resolve().then(() => client.query(unlock))
        unlockPromise.catch(() => {})
        await Promise.race([
          unlockPromise,
          new Promise((_, reject) => {
            unlockTimer = setTimeout(() => reject(makeTimeoutError('scheduled_sync_unlock_timeout')), unlockTimeoutMs)
            unlockTimer.unref?.()
          }),
        ])
      } catch (error) {
        broken ||= error
      } finally {
        clearTimeout(unlockTimer)
      }
    }
    releaseClient(broken)
  }
}

export function startVpsScheduler({
  database, intervalMs, sync, onError,
  timeoutMs = 100_000, skipAlertThreshold = 3,
}) {
  let timer
  let running
  let closed = false
  let inFlight = false
  const stats = {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastErrorCode: null,
    consecutiveFailures: 0,
    consecutiveSkips: 0,
    totalSkips: 0,
    timeouts: 0,
  }

  function tick() {
    if (closed) return
    inFlight = true
    stats.lastAttemptAt = new Date().toISOString()
    running = runExclusively(database, sync, { timeoutMs }).then(result => {
      if (result?.acquired) {
        stats.consecutiveSkips = 0
        stats.consecutiveFailures = 0
        stats.lastSuccessAt = new Date().toISOString()
      } else {
        stats.consecutiveSkips += 1
        stats.totalSkips += 1
        if (skipAlertThreshold > 0 && stats.consecutiveSkips >= skipAlertThreshold) {
          stats.lastErrorCode = 'scheduled_sync_lock_stuck'
          stats.lastErrorAt = new Date().toISOString()
          onError?.('scheduled_sync_lock_stuck')
        }
      }
    }).catch(error => {
      const code = error?.code === 'scheduled_sync_timeout' ? 'scheduled_sync_timeout' : 'scheduled_sync_failed'
      stats.consecutiveFailures += 1
      if (code === 'scheduled_sync_timeout') stats.timeouts += 1
      stats.lastErrorCode = code
      stats.lastErrorAt = new Date().toISOString()
      onError?.(code)
    }).finally(() => {
      inFlight = false
      if (!closed) {
        timer = setTimeout(tick, intervalMs)
        timer.unref?.()
      }
    })
  }
  if (intervalMs > 0) tick()

  async function stop() {
    closed = true
    clearTimeout(timer)
    await running
  }
  stop.getStats = () => ({ running: inFlight, ...stats })
  return stop
}
