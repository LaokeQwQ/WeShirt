const maxReuseMs = 10 * 60_000
const maxClockSkewMs = 60_000

/** Keep the database SDK's authentication and transport while reusing its
 * short-lived service credential inside one function process. */
export function createFunctionRdb(app, { now = () => performance.now() } = {}) {
  const auth = app.auth()
  const requestCredential = auth.getClientCredential.bind(auth)
  let cached
  let inFlight

  auth.getClientCredential = function () {
    if (cached && cached.until > now()) return Promise.resolve(cached.credential)
    cached = undefined
    if (!inFlight) {
      const started = now()
      inFlight = Promise.resolve().then(async () => {
        const result = await requestCredential()
        const token = result?.access_token
        if (typeof token !== 'string' || !/^[\x21-\x7e]{1,16384}$/.test(token)) {
          throw new Error('cloudbase_database_credential_unavailable')
        }
        const credential = Object.freeze({ access_token: token })
        const ttl = result.expires_in
        if (Number.isFinite(ttl)) {
          const validMs = ttl * 1000
          if (validMs <= now() - started) throw new Error('cloudbase_database_credential_unavailable')
          const safetyMs = Math.min(validMs / 10, maxClockSkewMs)
          const until = started + Math.min(validMs - safetyMs, maxReuseMs)
          if (until > now()) cached = { credential, until }
        }
        return credential
      }).finally(() => { inFlight = undefined })
    }
    return inFlight
  }
  // SDK 3.18.7 obtains credentials through app.auth() for each rdb query.
  // The function owns this app instance and uses it solely for PostgreSQL.
  app.auth = () => auth
  return app.rdb()
}
