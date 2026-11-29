export function communityAccessKey(user) {
  return JSON.stringify([user.user?.id || '', user.token || '', user.user?.dormBuilding || ''])
}

export function createCommunityViewCache({ now = Date.now, maxAgeMs = 30000 } = {}) {
  const entries = new Map()
  let owner = null

  return {
    setSession(next) {
      if (next === owner) return
      owner = next
      entries.clear()
    },
    peek(session, key) {
      if (session !== owner) return null
      const entry = entries.get(key)
      return entry && now() - entry.savedAt < maxAgeMs ? entry.value : null
    },
    save(session, key, value) {
      if (session !== owner) return
      entries.delete(key)
      entries.set(key, { value, savedAt: now() })
      while (entries.size > 12) entries.delete(entries.keys().next().value)
    },
    invalidate(session, key) {
      if (session === owner) entries.delete(key)
    },
    clear(session) {
      if (session === owner) entries.clear()
    },
  }
}

// Reopening a view can reuse recent data for this tab's current account only.
export const communityViewCache = createCommunityViewCache()
