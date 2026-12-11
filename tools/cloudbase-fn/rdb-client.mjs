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
        const token = typeof result === 'string' ? result : result?.access_token
        if (typeof token !== 'string' || !/^[\x21-\x7e]{1,16384}$/.test(token)) {
          throw new Error('cloudbase_database_credential_unavailable')
        }
        const credential = Object.freeze({ access_token: token })
        const ttl = result && typeof result === 'object' ? result.expires_in : undefined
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
  // SDK 3.x obtains credentials through app.auth().getClientCredential(), while
  // SDK 4.x (@cloudbase/js-sdk) obtains the raw access_token string through
  // app.request.reqClass.getClientCredential(). Route both through this cache.
  app.auth = () => auth
  for (const transport of new Set([app.request?.reqClass, app.requestClient])) {
    if (transport && typeof transport.getClientCredential === 'function') {
      transport.getClientCredential = async () => (await auth.getClientCredential()).access_token
    }
  }
  return app.rdb()
}
