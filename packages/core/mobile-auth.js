// Native sessions deliberately require linearizable, durable compare-and-set.
// The generic site store and withOperationLock do not provide that guarantee.
import { timingSafeEqual, newUserId } from './auth.js'
import { createDingTalk } from './dingtalk.js'
import { findExistingUser } from './account.js'
import { buildUser, normalizeAvatarUrl } from './profile.js'

export const MOBILE_PACKAGE = 'com.laoke.weshirt'
export const MOBILE_IOS_BUNDLE_ID = MOBILE_PACKAGE
export const MOBILE_ACCESS_SECONDS = 900
export const MOBILE_REFRESH_SECONDS = 30 * 24 * 60 * 60
const MOBILE_SESSION_MAX_MS = 90 * 24 * 60 * 60 * 1000
const MOBILE_REFRESH_MS = MOBILE_REFRESH_SECONDS * 1000
const CHALLENGE_SECONDS = 180
const enc = new TextEncoder()
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const idOK = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,80}$/.test(value)
const random = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export const mobileDigest = async value => {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value)))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export class MobileError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status }
}
const authFailures = new WeakMap()
export const mobileAuthFailureDiagnostics = error => error && typeof error === 'object' ? authFailures.get(error) || null : null
async function authStage(stage, operation) {
  try { return await operation() }
  catch (error) {
    const problem = error instanceof Error ? error : new Error('mobile_auth_unavailable')
    // Only fixed categories and call-site stages cross into audit. Never retain
    // exception messages, request bodies, identifiers or provider responses.
    const category = problem instanceof MobileError ? problem.code === 'mobile_busy' ? 'mobile_cas_contention' : 'mobile_auth_rejected' :
      problem.message === 'mobile_store_unavailable' ? 'mobile_store_unavailable' :
      problem.code === 'site_store_unavailable' ? 'site_store_unavailable' :
      problem.name === 'TimeoutError' ? 'timeout' : problem.name === 'AbortError' ? 'aborted' : 'mobile_auth_unavailable'
    if (!authFailures.has(problem)) authFailures.set(problem, Object.freeze({ stage, category }))
    throw problem
  }
}
const fail = (code, message, status) => { throw new MobileError(code, message, status) }
const publicUser = user => ({ id: user.id, nick: user.nick || '', avatar: user.avatar || null, avatarUrl: user.avatarUrl || null, dormBuilding: user.dormBuilding || null })
const invalidRefresh = () => fail('invalid_refresh_token', '登录状态已过期，请重新登录', 401)

/**
 * Atomic adapter v1: consistency='linearizable', durable=true,
 * get(key) => null | {version: opaque, value: JSON};
 * compareAndSet(key, expectedVersion|null, value, {expiresAt: epochMs}) => boolean.
 * Expiry, absent-key creation and each CAS must be atomic across all workers;
 * reads must bypass caches. Exceptions must propagate, never pretend success.
 */
export function createMobileAuth({ store, env = {}, atomicStore, identityProvider, directoryProvider, nickFromDing, ensureUniqueNick, now = Date.now } = {}) {
  const atomicReady = atomicStore?.consistency === 'linearizable' && atomicStore?.durable === true && typeof atomicStore.get === 'function' && typeof atomicStore.compareAndSet === 'function'
  const iosBundleId = typeof env.MOBILE_IOS_BUNDLE_ID === 'string' && /^[A-Za-z0-9.-]{3,128}$/.test(env.MOBILE_IOS_BUNDLE_ID.trim())
    ? env.MOBILE_IOS_BUNDLE_ID.trim() : MOBILE_IOS_BUNDLE_ID
  const androidCredentials = {
    clientId: env.DINGTALK_MOBILE_CLIENT_ID,
    clientSecret: env.DINGTALK_MOBILE_CLIENT_SECRET,
    redirectUri: env.DINGTALK_MOBILE_REDIRECT_URI,
  }
  const iosCredentials = {
    clientId: env.DINGTALK_IOS_CLIENT_ID || env.DINGTALK_MOBILE_CLIENT_ID,
    clientSecret: env.DINGTALK_IOS_CLIENT_SECRET || env.DINGTALK_MOBILE_CLIENT_SECRET,
    redirectUri: env.DINGTALK_IOS_REDIRECT_URI || env.DINGTALK_MOBILE_REDIRECT_URI,
  }
  const credsValid = creds => typeof creds.clientId === 'string' && creds.clientId.length > 0 && typeof creds.clientSecret === 'string' && creds.clientSecret.length >= 16 && validRedirect(creds.redirectUri)
  const androidConfigured = env.MOBILE_AUTH_ENABLED === 'true' && credsValid(androidCredentials)
  const iosConfigured = env.MOBILE_AUTH_ENABLED === 'true' && credsValid(iosCredentials)
  const enabled = (androidConfigured || iosConfigured) && atomicReady
  const iosEnabled = iosConfigured && atomicReady
  const storeIsPostgres = store?.kind === 'postgres' || ['postgres', 'cloudbase-postgres'].includes(env.__STORE_INFO__?.kind)
  const autoCreateEnabled = storeIsPostgres && atomicReady && env.MOBILE_AUTO_CREATE_ACCOUNT !== 'false'
  const credentialsForPlatform = platform => platform === 'ios' ? iosCredentials : androidCredentials
  const resolveDirectory = typeof directoryProvider === 'function' ? () => directoryProvider(env, store) : () => createDingTalk(env)
  const provider = identityProvider || {
    async exchange(authCode, { platform = 'android' } = {}) {
      // Unified OAuth codes belong to the registered native application, not the website fallback.
      const creds = credentialsForPlatform(platform)
      const dt = createDingTalk({ ...env, DINGTALK_APP_KEY: creds.clientId, DINGTALK_APP_SECRET: creds.clientSecret })
      const token = await dt.exchangeUserCode(authCode)
      if (!token.ok) fail(token.err === 'invalid_code' ? 'invalid_auth_code' : 'mobile_identity_unavailable', '钉钉授权未完成，请重新登录', token.err === 'invalid_code' ? 400 : 502)
      const me = await dt.fetchUserMe(token.accessToken)
      if (!me.ok || typeof me.unionId !== 'string' || !me.unionId) fail('mobile_identity_unavailable', '无法确认钉钉身份，请重新登录', 502)
      return { unionId: me.unionId, nick: me.nick || '', avatarUrl: me.avatarUrl || '', mobile: me.mobile || '' }
    },
  }
  function requireEnabled() { if (!enabled) fail('mobile_auth_not_configured', '原生登录尚未完成配置', 503) }
  async function cas(key, previous, value, expiresAt) {
    return atomicStore.compareAndSet(key, previous?.version ?? null, value, { expiresAt })
  }
  async function limit(key, maximum, windowMs = 60000) {
    const at = now(), bucketKey = 'mobile:limit:' + key + ':' + Math.floor(at / windowMs)
    const deadline = at + 2000
    for (let attempt = 0; attempt < 16 && (attempt === 0 || now() < deadline); attempt++) {
      const row = await atomicStore.get(bucketKey)
      if ((row?.value?.count || 0) >= maximum) fail('mobile_rate_limited', '操作太频繁，请稍后重试', 429)
      if (await cas(bucketKey, row, { count: (row?.value?.count || 0) + 1 }, at + windowMs * 2)) return
      // A definite false means another worker won; reread after jitter rather
      // than keeping all contenders in lockstep. Thrown/uncertain writes are
      // never repeated. Neither quotas nor provider exchanges are retried here.
      const remaining = deadline - now()
      if (attempt === 15 || remaining <= 0) break
      const spread = Math.min(160, 20 * 2 ** Math.min(attempt, 3))
      await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 10 + Math.floor(Math.random() * spread))))
    }
    fail('mobile_busy', '请求繁忙，请稍后重试', 503)
  }
  async function acquireAccountLock(unionId) {
    const lockKey = 'mobile:account-lock:' + await mobileDigest(unionId)
    const token = random()
    const deadline = now() + 3000
    for (let attempt = 0; attempt < 12 && (attempt === 0 || now() < deadline); attempt++) {
      const row = await atomicStore.get(lockKey)
      if (!row && await cas(lockKey, null, { owner: token }, now() + 15000)) {
        return async () => {
          const current = await atomicStore.get(lockKey).catch(() => null)
          if (current?.value?.owner === token) {
            await cas(lockKey, current, { owner: '' }, now() + 1).catch(() => {})
          }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 40 + attempt * 25))
    }
    fail('mobile_busy', '账号正在初始化，请稍后重试', 503)
  }
  async function knownUser(identity) {
    if (!object(identity) || typeof identity.unionId !== 'string' || !identity.unionId || identity.unionId.length > 256) fail('invalid_identity', '无法确认钉钉身份', 502)
    const userId = await store.get('userByUnionId:' + identity.unionId, null)
    let user = userId ? await store.get('user:' + userId, null) : null
    if (user?.id !== userId || user?.dingUnionId !== identity.unionId) user = null
    if (!user) {
      // A directory lookup is an identity proof; phone and display name are not.
      const directory = await resolveDirectory()
      const result = await directory.getUserIdByUnionId(identity.unionId)
      const dingUserId = result?.ok && typeof result.userId === 'string' ? result.userId : ''
      if (result?.err === 'member_not_found') fail('account_not_in_org', '此钉钉账号尚未加入组织，请先加入后重新登录', 403)
      if (!dingUserId) fail('mobile_directory_unavailable', '暂时无法核验钉钉组织身份，请稍后重试', result?.status === 503 ? 503 : 502)
      const mapped = await store.get('userByDing:' + dingUserId, null)
      const candidate = mapped ? await store.get('user:' + mapped, null) : null
      if (candidate?.id === mapped && candidate.dingUserId === dingUserId && (!candidate.dingUnionId || candidate.dingUnionId === identity.unionId)) user = candidate
      if (!user && autoCreateEnabled) {
        let mobile = typeof identity.mobile === 'string' ? identity.mobile.trim() : ''
        if (!mobile && typeof directory.getUserProfile === 'function') {
          try {
            const prof = await directory.getUserProfile(dingUserId)
            if (prof?.ok && prof.mobile) mobile = String(prof.mobile).trim()
          } catch { /* Mobile lookup is optional when directory permission is absent. */ }
        }
        const release = await acquireAccountLock(identity.unionId)
        try {
          const found = await findExistingUser(store, { dingUserId, unionId: identity.unionId, mobile })
          if (found.user?.id) {
            const fresh = await store.get('user:' + found.user.id, null)
            user = fresh || found.user
            if (!user.dingUnionId || !user.dingUserId) {
              user = { ...user, dingUserId: user.dingUserId || dingUserId, dingUnionId: user.dingUnionId || identity.unionId }
              await Promise.all([
                store.put('user:' + user.id, user),
                store.put('userByDing:' + dingUserId, user.id),
                store.put('userByUnionId:' + identity.unionId, user.id),
              ])
            }
          } else {
            const created = buildUser(newUserId())
            created.dingUserId = dingUserId
            created.dingUnionId = identity.unionId
            if (identity.nick) created.dingNick = String(identity.nick).slice(0, 32)
            if (mobile) created.mobile = mobile.slice(0, 20)
            const autoNick = identity.nick && typeof nickFromDing === 'function' ? nickFromDing(identity.nick) : ''
            if (autoNick) {
              created.nick = typeof ensureUniqueNick === 'function' ? await ensureUniqueNick(store, autoNick) : autoNick
              created.nickAuto = true
            }
            const avatar = normalizeAvatarUrl(identity.avatarUrl)
            if (avatar) {
              created.avatarUrl = avatar
              created.avatarAuto = true
            }
            await Promise.all([
              store.put('user:' + created.id, created),
              store.put('userByDing:' + dingUserId, created.id),
              store.put('userByUnionId:' + identity.unionId, created.id),
            ])
            user = created
          }
        } finally {
          await release()
        }
      }
    }
    // Eventual KV deployments require an existing verified account.
    if (!user?.id) fail('account_link_required', '此钉钉账号尚未关联本站账号，请联系管理员', 409)
    if (user.disabled || user.blocked) fail('account_disabled', '当前账号不可用', 403)
    return user
  }
  function response(sessionId, access, refresh, user) {
    return { accessToken: `ma1.${sessionId}.${access}`, tokenType: 'Bearer', expiresIn: MOBILE_ACCESS_SECONDS, refreshToken: `mr1.${sessionId}.${refresh}`, refreshExpiresIn: MOBILE_REFRESH_SECONDS, user: publicUser(user) }
  }
  function parseToken(value, prefix) {
    if (typeof value !== 'string' || value.length > 200) return null
    const parts = value.split('.')
    return parts.length === 3 && parts[0] === prefix && /^[A-Za-z0-9_-]{43}$/.test(parts[1]) && /^[A-Za-z0-9_-]{43}$/.test(parts[2]) ? { sessionId: parts[1], secret: parts[2] } : null
  }
  async function accessContext(token, readProfile = uid => store.get('user:' + uid, null)) {
    if (!enabled) return null
    const parsed = parseToken(token, 'ma1')
    if (!parsed) return null
    const row = await atomicStore.get('mobile:session:' + parsed.sessionId), session = row?.value
    if (!session || session.revoked || !Number.isFinite(session.accessExpiresAt) || !Number.isFinite(session.refreshExpiresAt) || session.accessExpiresAt <= now() || session.refreshExpiresAt <= now() || !timingSafeEqual(session.accessHash, await mobileDigest(parsed.secret))) return null
    const user = await readProfile(session.userId)
    return user?.id === session.userId && !user.disabled && !user.blocked ? { userId: user.id, sessionId: parsed.sessionId, installationId: session.installationId } : null
  }
  async function disableInstallation(session) {
    const key = 'mobile:installation:' + session.installationId
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await atomicStore.get(key)
      // Replaying an older session's logout must not unregister the replacement
      // session on the same phone. New registrations carry the verified owner.
      if (row?.value.userId === session.userId && row.value.sessionId && row.value.sessionId !== session.sessionId) return
      if (!row || row.value.userId !== session.userId) break
      if (await cas(key, row, { ...row.value, userId: null, notificationsEnabled: false, token: null, provider: null, pushEnvironment: null, liveActivityPushToStartToken: null, updatedAt: new Date(now()).toISOString() }, now() + 90 * 86400000)) break
      if (attempt === 2) fail('mobile_busy', '设备通知解绑未完成，请重试退出', 503)
    }
    const indexKey = 'mobile:installation-index:' + session.userId
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await atomicStore.get(indexKey)
      if (!row || row.value.owners?.[session.installationId] && row.value.owners[session.installationId] !== session.sessionId) return
      if (!(row.value.installations || []).includes(session.installationId) && !(row.value.outbox || []).some(event => event.deliveries?.[session.installationId]?.state !== undefined && event.deliveries[session.installationId].state !== 'suppressed')) return
      const owners = { ...row.value.owners }; delete owners[session.installationId]
      const next = { ...row.value, owners, installations: (row.value.installations || []).filter(id => id !== session.installationId), outbox: (row.value.outbox || []).map(event => ({ ...event, deliveries: { ...event.deliveries, [session.installationId]: { state: 'suppressed' } } })) }
      if (await cas(indexKey, row, next, now() + 90 * 86400000)) return
    }
    fail('mobile_busy', '设备通知解绑未完成，请重试退出', 503)
  }
  return {
    enabled, atomicReady,
    config() { return { enabled, provider: 'dingtalk-native', authCodeType: 'dingtalk-ddopenauth', reason: enabled ? null : 'mobile_auth_not_configured', accessTokenTtlSeconds: MOBILE_ACCESS_SECONDS, refreshTokenTtlSeconds: MOBILE_REFRESH_SECONDS } },
    iosConfig() { return { bundleId: iosBundleId, authEnabled: iosEnabled } },
    async challenge(body) {
      requireEnabled()
      if (!object(body) || !idOK(body.installationId) || !idOK(body.state) || !/^[A-Za-z0-9_-]{43}$/.test(body.codeChallenge || '') ||
        Object.keys(body).some(key => !['installationId', 'state', 'platform', 'packageName', 'bundleId', 'codeChallenge'].includes(key))) {
        fail('bad_param', '登录请求无效')
      }
      const platform = body.platform
      if (platform === 'android') {
        if (!androidConfigured || body.packageName !== MOBILE_PACKAGE || Object.hasOwn(body, 'bundleId')) fail('bad_param', '登录请求无效')
      } else if (platform === 'ios') {
        if (!iosConfigured) fail('mobile_auth_not_configured', 'iOS 原生登录尚未完成配置', 503)
        const bundle = body.bundleId ?? body.packageName
        if (bundle !== iosBundleId || (body.bundleId && body.packageName && body.bundleId !== body.packageName)) fail('bad_param', '登录请求无效')
      } else {
        fail('bad_param', '登录请求无效')
      }
      await authStage('challenge_limit_global', () => limit('challenge-global', 120))
      await authStage('challenge_limit_installation', async () => limit('challenge-' + await mobileDigest(body.installationId), 5))
      const challengeId = random(), expiresAt = now() + CHALLENGE_SECONDS * 1000
      const persisted = {
        installationId: body.installationId,
        state: body.state,
        platform,
        codeChallenge: body.codeChallenge,
        ...(platform === 'ios' ? { bundleId: iosBundleId } : { packageName: MOBILE_PACKAGE }),
        expiresAt,
        consumed: false,
      }
      await authStage('challenge_save', async () => {
        if (!await cas('mobile:challenge:' + challengeId, null, persisted, expiresAt)) fail('mobile_busy', '请求繁忙，请重试', 503)
      })
      const creds = credentialsForPlatform(platform)
      return {
        challengeId,
        state: body.state,
        expiresIn: CHALLENGE_SECONDS,
        provider: {
          clientId: creds.clientId,
          scope: 'openid',
          packageName: platform === 'android' ? MOBILE_PACKAGE : iosBundleId,
          ...(platform === 'ios' ? { bundleId: iosBundleId } : {}),
          redirectUri: creds.redirectUri,
        },
      }
    },
    async exchange(body) {
      requireEnabled()
      if (!object(body) || !/^[A-Za-z0-9_-]{43}$/.test(body.challengeId || '') || !idOK(body.state) || !/^[A-Za-z0-9._~-]{43,128}$/.test(body.codeVerifier || '') || typeof body.authCode !== 'string' || !body.authCode || body.authCode.length > 2048 || /[\u0000-\u0020\u007f]/.test(body.authCode) || Object.keys(body).some(key => !['challengeId', 'state', 'codeVerifier', 'authCode'].includes(key))) fail('bad_param', '登录请求无效')
      await authStage('exchange_limit', () => limit('exchange-global', 120))
      const key = 'mobile:challenge:' + body.challengeId, row = await authStage('exchange_challenge_read', () => atomicStore.get(key)), challenge = row?.value
      if (!challenge || challenge.consumed || challenge.expiresAt <= now() || !timingSafeEqual(challenge.state, body.state) || !timingSafeEqual(challenge.codeChallenge, await mobileDigest(body.codeVerifier))) fail('invalid_challenge', '登录验证已失效，请重新登录', 400)
      await authStage('exchange_challenge_consume', async () => {
        if (!await cas(key, row, { ...challenge, consumed: true }, challenge.expiresAt)) fail('invalid_challenge', '登录验证已使用，请重新登录', 409)
      })
      const identity = await authStage('exchange_identity', () => provider.exchange(body.authCode, { platform: challenge.platform || 'android' })), user = await authStage('exchange_account', () => knownUser(identity))
      const sessionId = random(), access = random(), refresh = random(), at = now(), expiresAt = at + MOBILE_REFRESH_MS
      const session = { sessionId, userId: user.id, installationId: challenge.installationId, accessHash: await mobileDigest(access), accessExpiresAt: at + MOBILE_ACCESS_SECONDS * 1000, refreshHash: await mobileDigest(refresh), refreshExpiresAt: expiresAt, hardExpiresAt: at + MOBILE_SESSION_MAX_MS, revoked: false }
      await authStage('exchange_session_save', async () => {
        if (!await cas('mobile:session:' + sessionId, null, session, expiresAt)) fail('mobile_busy', '登录未完成，请重新登录', 503)
      })
      return response(sessionId, access, refresh, user)
    },
    async verifyAccessToken(token) {
      return (await accessContext(token))?.userId || null
    },
    verifyAccessContext: accessContext,
    async refresh(body) {
      requireEnabled()
      if (!object(body) || !idOK(body.installationId) || Object.keys(body).some(key => !['installationId', 'refreshToken'].includes(key))) invalidRefresh()
      const parsed = parseToken(body.refreshToken, 'mr1')
      if (!parsed) invalidRefresh()
      await authStage('refresh_limit', async () => limit('refresh-' + await mobileDigest(body.installationId), 10))
      const key = 'mobile:session:' + parsed.sessionId, row = await authStage('refresh_session_read', () => atomicStore.get(key)), session = row?.value
      if (!session || session.revoked || session.installationId !== body.installationId || !Number.isFinite(session.refreshExpiresAt) || session.refreshExpiresAt <= now() || !timingSafeEqual(session.refreshHash, await mobileDigest(parsed.secret))) invalidRefresh()
      const user = await authStage('refresh_account', async () => {
        const profile = await store.get('user:' + session.userId, null)
        if (!profile) fail('mobile_identity_unavailable', '账号资料暂未同步，请稍后重试', 503)
        return profile
      })
      // A missing profile can be a transient KV read across regions. Keep the
      // current refresh credential usable until the account can be checked.
      if (user?.id !== session.userId || user.disabled || user.blocked) invalidRefresh()
      const access = random(), refresh = random(), at = now()
      // Existing sessions all used a fixed 30-day expiry, so its original
      // issue time can be recovered until the first successful rotation.
      const hardExpiresAt = session.hardExpiresAt ?? session.refreshExpiresAt - MOBILE_REFRESH_MS + MOBILE_SESSION_MAX_MS
      const refreshExpiresAt = Math.min(at + MOBILE_REFRESH_MS, hardExpiresAt)
      if (session.refreshExpiresAt <= at || refreshExpiresAt <= at) invalidRefresh()
      // Rotate both credentials in one durable CAS. Exactly one concurrent
      // refresh wins. A missing bridge response can be checked by reading back.
      const next = { ...session, accessHash: await mobileDigest(access), accessExpiresAt: Math.min(at + MOBILE_ACCESS_SECONDS * 1000, refreshExpiresAt), refreshHash: await mobileDigest(refresh), refreshExpiresAt, hardExpiresAt }
      await authStage('refresh_session_rotate', async () => {
        let rotated
        try { rotated = await cas(key, row, next, refreshExpiresAt) }
        catch (error) {
          if (error?.message !== 'mobile_store_unavailable') throw error
          const saved = (await atomicStore.get(key).catch(() => null))?.value
          if (!saved || saved.revoked || saved.userId !== next.userId || saved.installationId !== next.installationId ||
            saved.accessExpiresAt !== next.accessExpiresAt || saved.refreshExpiresAt !== next.refreshExpiresAt ||
            !timingSafeEqual(saved.accessHash, next.accessHash) || !timingSafeEqual(saved.refreshHash, next.refreshHash)) throw error
          rotated = true
        }
        if (!rotated) invalidRefresh()
      })
      return { ...response(parsed.sessionId, access, refresh, user), expiresIn: Math.floor((next.accessExpiresAt - at) / 1000), refreshExpiresIn: Math.floor((refreshExpiresAt - at) / 1000) }
    },
    async logout(body) {
      requireEnabled()
      if (!object(body) || !idOK(body.installationId) || Object.keys(body).some(key => !['installationId', 'refreshToken'].includes(key))) invalidRefresh()
      const parsed = parseToken(body.refreshToken, 'mr1')
      if (!parsed) invalidRefresh()
      const key = 'mobile:session:' + parsed.sessionId
      for (let attempt = 0; attempt < 3; attempt++) {
        const row = await atomicStore.get(key), session = row?.value
        if (!session || session.installationId !== body.installationId || !Number.isFinite(session.refreshExpiresAt) || session.refreshExpiresAt <= now() || !timingSafeEqual(session.refreshHash, await mobileDigest(parsed.secret))) invalidRefresh()
        if (session.revoked) { await disableInstallation({ ...session, sessionId: parsed.sessionId }); return { ok: true } }
        if (await cas(key, row, { ...session, revoked: true, accessHash: '', refreshHash: session.refreshHash }, session.refreshExpiresAt)) { await disableInstallation({ ...session, sessionId: parsed.sessionId }); return { ok: true } }
      }
      invalidRefresh()
    },
  }
}

function validRedirect(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.hash && value.length <= 2048 } catch { return false }
}
