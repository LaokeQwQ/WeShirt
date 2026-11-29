import { readMany } from '../packages/core/site-store.js'

const snapshots = new WeakMap()

/** Request-only promise cache: never shares identities or permissions between
 * requests, and is deliberately bypassed when a mutation revalidates access. */
export function communitySnapshot(c, store) {
  let snapshot = snapshots.get(c)
  if (!snapshot) {
    const reads = new Map(), references = new Map()
    let pending = []
    const flush = async () => {
      const jobs = pending
      pending = []
      try {
        const values = await readMany(store, jobs.map(({ key, fallback }) => [key, fallback]))
        jobs.forEach((job, index) => job.resolve(values[index]))
      } catch (error) { for (const job of jobs) job.reject(error) }
    }
    const cachedStore = {
      get(key, fallback = null) {
        if (!reads.has(key)) reads.set(key, new Promise((resolve, reject) => {
          if (!pending.length) void Promise.resolve().then(flush)
          pending.push({ key, fallback, resolve, reject })
        }))
        return reads.get(key)
      },
      getMany(entries) { return Promise.all(entries.map(([key, fallback]) => cachedStore.get(key, fallback))) },
    }
    snapshot = { store: cachedStore, references }
    snapshots.set(c, snapshot)
  }
  return snapshot
}
