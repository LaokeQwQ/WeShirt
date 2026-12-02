// Session-level lock stays held while business queries use other pool
// connections. PostgreSQL releases it if the scheduler process disconnects.
const lock = 'SELECT pg_catalog.pg_try_advisory_lock(952275833, 1) AS acquired'
const unlock = 'SELECT pg_catalog.pg_advisory_unlock(952275833, 1)'

export async function runExclusively(database, job) {
  const client = await database.connect()
  let acquired = false
  let broken
  const connectionError = error => { broken = error }
  client.on('error', connectionError)
  try {
    const { rows } = await client.query(lock)
    acquired = rows[0]?.acquired === true
    if (acquired) await job()
  } finally {
    if (acquired && !broken) {
      try { await client.query(unlock) } catch (error) { broken = error }
    }
    client.removeListener('error', connectionError)
    client.release(broken)
  }
}

export function startVpsScheduler({ database, intervalMs, sync, onError }) {
  let timer
  let running
  let closed = false

  function tick() {
    if (closed) return
    running = runExclusively(database, sync).catch(() => onError('scheduled_sync_failed')).finally(() => {
      if (!closed) {
        timer = setTimeout(tick, intervalMs)
        timer.unref()
      }
    })
  }
  if (intervalMs > 0) tick()

  return async function stop() {
    closed = true
    clearTimeout(timer)
    await running
  }
}
