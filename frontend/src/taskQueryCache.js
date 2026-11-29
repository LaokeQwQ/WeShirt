export function taskSessionKey(user) {
  return user.ready && user.user?.id && user.token ? JSON.stringify([user.user.id, user.token]) : ''
}

// A recent server projection is only a view while an authorized read runs.
export function createTaskQuery(request, { now = Date.now, maxAgeMs = 20000 } = {}) {
  let session = '', revision = 0, cached = null, pending = null
  const taken = new Map()

  function invalidate(key) {
    if (!key || key !== session) return
    revision++
    cached = null
    pending = null
  }

  function read(key) {
    if (!key || key !== session) return Promise.resolve(null)
    if (pending) return pending
    const version = revision
    const job = (async () => {
      const data = await request()
      if (key !== session || version !== revision) return null
      if (!Array.isArray(data?.tasks)) throw new Error('洗衣记录格式有误，请重试')
      const tasks = data.tasks.map(task => {
        if (!taken.has(task.id)) return task
        if (task.done) { taken.delete(task.id); return task }
        return { ...task, done: true, takenAt: taken.get(task.id), takeState: 'taken' }
      })
      return cached = { tasks, serverNow: data.serverNow, receivedAt: now(), revision: version }
    })().catch(error => {
      if (version === revision && [401, 403].includes(error?.status)) invalidate(key)
      throw error
    }).finally(() => { if (pending === job) pending = null })
    pending = job
    return job
  }

  return {
    setSession(key) {
      if (key === session) return
      invalidate(session)
      session = key
      taken.clear()
    },
    peek(key) {
      return key && key === session && cached && now() - cached.receivedAt < maxAgeMs ? cached : null
    },
    isCurrent(key, snapshot) { return Boolean(key && key === session && snapshot?.revision === revision) },
    invalidate,
    read,
    markTaken(key, task) {
      if (!key || key !== session || !task?.id || task.done !== true) return
      invalidate(key)
      taken.set(task.id, task.takenAt || new Date(now()).toISOString())
      while (taken.size > 100) taken.delete(taken.keys().next().value)
    },
  }
}
