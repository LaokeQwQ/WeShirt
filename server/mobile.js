import { createMobileAuth, MOBILE_PACKAGE, MobileError, mobileAuthFailureDiagnostics } from '../packages/core/mobile-auth.js'
import { readBoundedJson } from '../packages/core/assistant.js'
import { scopedFavoriteMachines } from '../packages/core/favorites.js'
import { DORM_BUILDINGS, normalizeDormBuilding } from '../packages/core/buildings.js'
import { getUserPermissions } from '../packages/core/permissions.js'
import { applyRegisteredAvailability } from '../packages/core/availability.js'
import { taskLifecycle } from '../packages/core/task-retention.js'
import { resolveMachineTime } from '../packages/core/machine-time.js'
import { verifyRequestMobileAccess } from '../packages/core/auth.js'
import { APNS_TOKEN_RE } from '../packages/core/apns.js'
import { recordRequestFailure } from './request-safety.js'

export { createMobileAuth }
const idOK = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,80}$/.test(value)
const fail = (code, message, status) => { throw new MobileError(code, message, status) }
const publicInstallation = row => row ? {
  installationId: row.installationId,
  provider: row.provider,
  notificationsEnabled: row.notificationsEnabled,
  appVersion: row.appVersion,
  platform: row.platform || null,
  pushEnvironment: row.pushEnvironment || null,
  liveActivityPushToStartRegistered: Boolean(row.liveActivityPushToStartToken),
  updatedAt: row.updatedAt,
} : null

export function registerMobileRoutes(app, { store, env = {}, authenticate, getBoard, auth, atomicStore, pushProviders = [], mobilePush }) {
  const providers = [...new Set(pushProviders)].filter(value => ['fcm', 'upush', 'apns'].includes(value))
  const pushEnabled = auth.atomicReady && env.MOBILE_PUSH_ENABLED === 'true' && providers.length > 0
  const allowSandbox = env.APNS_ALLOW_SANDBOX !== 'false'
  const wrap = handler => async c => {
    try { return c.json(await handler(c), 200, { 'Cache-Control': 'private, no-store' }) }
    catch (error) {
      const diagnostic = mobileAuthFailureDiagnostics(error)
      if (diagnostic) { c.set('authStage', diagnostic.stage); c.set('failureCategory', diagnostic.category) }
      else if (!(error instanceof MobileError)) recordRequestFailure(c, error)
      const known = error instanceof MobileError
      return c.json({ error: { code: known ? error.code : error?.code === 'body_too_large' ? 'too_large' : 'mobile_unavailable', message: known ? error.message : '移动服务暂不可用，请稍后重试' } }, known ? error.status : error?.code === 'body_too_large' ? 413 : 503, { 'Cache-Control': 'no-store' })
    }
  }
  const body = async c => {
    try { return await readBoundedJson(c.req.raw, 8192) }
    catch (error) { if (error?.code === 'body_too_large') throw error; fail('bad_param', '请求须为 JSON 对象', 400) }
  }
  const userContext = async c => {
    const actor = await authenticate(c), id = typeof actor === 'string' ? actor : actor?.id
    const user = id ? await store.get('user:' + id, null) : null
    if (!user || user.disabled || user.blocked) fail('unauthorized', '请先登录', 401)
    return user
  }
  app.get('/api/mobile/config', wrap(async () => {
    const ios = typeof auth.iosConfig === 'function' ? auth.iosConfig() : { bundleId: MOBILE_PACKAGE, authEnabled: false }
    const activeProviders = pushEnabled ? providers : []
    return {
      protocolVersion: 1,
      packageName: MOBILE_PACKAGE,
      auth: auth.config(),
      push: { registrationEnabled: pushEnabled, providers: activeProviders },
      realtime: { transport: 'http', minRefreshIntervalSeconds: 30 },
      widget: { enabled: true },
      platforms: {
        ios: {
          bundleId: ios.bundleId,
          authEnabled: ios.authEnabled,
          pushProviders: activeProviders.filter(item => item === 'apns'),
          liveActivityEnabled: Boolean(mobilePush?.liveActivityEnabled),
        },
      },
    }
  }))
  app.post('/api/mobile/auth/challenge', wrap(async c => auth.challenge(await body(c))))
  app.post('/api/mobile/auth/exchange', wrap(async c => auth.exchange(await body(c))))
  app.post('/api/mobile/auth/refresh', wrap(async c => auth.refresh(await body(c))))
  app.post('/api/mobile/auth/logout', wrap(async c => auth.logout(await body(c))))

  const installationContext = async c => {
    const user = await userContext(c), installationId = c.req.param('installationId')
    if (!idOK(installationId)) fail('bad_param', '设备编号无效', 400)
    const bearer = (c.req.header('authorization') || '').match(/^Bearer\s+(ma1\..+)$/i)
    const mobileSession = bearer ? await verifyRequestMobileAccess(c, auth) : null
    if (bearer && (!mobileSession || mobileSession.userId !== user.id || mobileSession.installationId !== installationId)) fail('installation_not_owned', '此登录会话不能修改其他设备', 403)
    if (!auth.atomicReady) fail('mobile_push_not_configured', '原生推送尚未完成配置', 503)
    const key = 'mobile:installation:' + installationId, row = await atomicStore.get(key)
    if (row?.value.userId && row.value.userId !== user.id) fail('installation_not_owned', '此设备绑定不属于当前账号', 403)
    return { user, installationId, key, row, mobileSession }
  }
  app.get('/api/mobile/installations/:installationId', wrap(async c => {
    const { row } = await installationContext(c)
    return { installation: publicInstallation(row?.value) }
  }))
  app.put('/api/mobile/installations/:installationId', wrap(async c => {
    const { user, installationId, key, row, mobileSession } = await installationContext(c), patch = await body(c)
    const allowedKeys = ['provider', 'token', 'notificationsEnabled', 'appVersion', 'platform', 'pushEnvironment', 'liveActivityPushToStartToken']
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
      Object.keys(patch).some(k => !allowedKeys.includes(k)) ||
      typeof patch.notificationsEnabled !== 'boolean' ||
      typeof patch.appVersion !== 'string' || !/^[A-Za-z0-9.+_-]{1,40}$/.test(patch.appVersion)) {
      fail('bad_param', '设备设置无效', 400)
    }
    if (patch.platform !== undefined && !['android', 'ios'].includes(patch.platform)) fail('bad_param', '平台标识无效', 400)
    const pushEnvironment = patch.pushEnvironment === undefined ? (patch.provider === 'apns' ? 'production' : null) : patch.pushEnvironment
    if (pushEnvironment !== null && !['production', 'sandbox'].includes(pushEnvironment)) fail('bad_param', '推送环境无效', 400)
    if (pushEnvironment === 'sandbox' && !allowSandbox) fail('bad_param', '服务端未开放沙盒推送环境', 400)
    if (patch.notificationsEnabled && (!pushEnabled || !providers.includes(patch.provider))) fail('mobile_push_not_configured', '所选推送通道尚未完成配置', 503)
    if (patch.notificationsEnabled) {
      if (patch.provider === 'apns') {
        if (typeof patch.token !== 'string' || !APNS_TOKEN_RE.test(patch.token)) fail('bad_param', 'APNs 推送凭据无效', 400)
      } else if (typeof patch.token !== 'string' || patch.token.length < 16 || patch.token.length > 4096 || /[\u0000-\u0020\u007f]/.test(patch.token)) {
        fail('bad_param', '推送凭据无效', 400)
      }
    }
    const hasStartToken = Object.hasOwn(patch, 'liveActivityPushToStartToken')
    if (hasStartToken && patch.liveActivityPushToStartToken !== null && (typeof patch.liveActivityPushToStartToken !== 'string' || !APNS_TOKEN_RE.test(patch.liveActivityPushToStartToken))) {
      fail('bad_param', '灵动岛启动令牌无效', 400)
    }
    const liveActivityPushToStartToken = !patch.notificationsEnabled
      ? null
      : hasStartToken
        ? patch.liveActivityPushToStartToken
        : (row?.value?.liveActivityPushToStartToken || null)
    const value = {
      userId: user.id,
      installationId,
      ...(mobileSession ? { sessionId: mobileSession.sessionId } : {}),
      platform: patch.platform || row?.value?.platform || (patch.provider === 'apns' ? 'ios' : 'android'),
      provider: patch.notificationsEnabled ? patch.provider : null,
      token: patch.notificationsEnabled ? patch.token : null,
      pushEnvironment: patch.notificationsEnabled && patch.provider === 'apns' ? pushEnvironment : null,
      liveActivityPushToStartToken,
      notificationsEnabled: patch.notificationsEnabled,
      appVersion: patch.appVersion,
      updatedAt: new Date().toISOString(),
    }
    if (patch.notificationsEnabled) await mobilePush?.register(user.id, installationId, mobileSession?.sessionId)
    if (!await atomicStore.compareAndSet(key, row?.version ?? null, value, { expiresAt: Date.now() + 90 * 86400000 })) fail('installation_conflict', '设备设置已更新，请刷新重试', 409)
    if (!patch.notificationsEnabled) await mobilePush?.remove(user.id, installationId, mobileSession?.sessionId)
    return { installation: publicInstallation(value) }
  }))
  const requireLiveActivitySession = async (c, installationId) => {
    const user = await userContext(c)
    const mobileSession = await verifyRequestMobileAccess(c, auth)
    if (!mobileSession || mobileSession.userId !== user.id || !idOK(installationId) || mobileSession.installationId !== installationId) {
      fail('installation_not_owned', '仅允许当前登录设备绑定灵动岛令牌', 403)
    }
    if (!mobilePush?.liveActivityEnabled) fail('mobile_push_not_configured', '灵动岛推送尚未完成配置', 503)
    return { user, mobileSession }
  }
  app.put('/api/mobile/live-activities/:taskId', wrap(async c => {
    const taskId = c.req.param('taskId'), patch = await body(c)
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(taskId) || !patch || typeof patch !== 'object' || Array.isArray(patch) ||
      Object.keys(patch).some(k => !['installationId', 'activityToken', 'pushEnvironment'].includes(k)) ||
      !APNS_TOKEN_RE.test(patch.activityToken || '') || !['production', 'sandbox'].includes(patch.pushEnvironment || 'production')) {
      fail('bad_param', '灵动岛令牌请求无效', 400)
    }
    const pushEnvironment = patch.pushEnvironment || 'production'
    if (pushEnvironment === 'sandbox' && !allowSandbox) fail('bad_param', '服务端未开放沙盒推送环境', 400)
    const { user } = await requireLiveActivitySession(c, patch.installationId)
    const rows = await store.get('tasks:' + user.id, [])
    const task = (Array.isArray(rows) ? rows : []).find(item => item?.id === taskId && !taskLifecycle(item).archived && !item.done && !item.takenAt)
    if (!task) fail('not_found', '目标任务不存在或已结束', 404)
    await mobilePush.registerLiveActivity(user.id, taskId, { installationId: patch.installationId, activityToken: patch.activityToken, pushEnvironment })
    return { ok: true, taskId }
  }))
  app.delete('/api/mobile/live-activities/:taskId', wrap(async c => {
    const taskId = c.req.param('taskId')
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(taskId)) fail('bad_param', '任务编号无效', 400)
    let installationId = c.req.query('installationId') || ''
    if (!installationId && c.req.raw.body !== null) {
      const parsed = await body(c).catch(() => ({}))
      installationId = typeof parsed?.installationId === 'string' ? parsed.installationId : ''
    }
    const { user } = await requireLiveActivitySession(c, installationId)
    await mobilePush.removeLiveActivity(user.id, taskId, installationId)
    return { ok: true, taskId }
  }))
  app.get('/api/mobile/widget-snapshot', wrap(async c => {
    const user = await userContext(c), site = await store.get('meta:site', {}), catalog = site.buildings || DORM_BUILDINGS
    const dormBuilding = normalizeDormBuilding(user.dormBuilding, catalog), access = await getUserPermissions(store, user, catalog)
    const allowed = key => access.permissions[key]?.view && (access.permissions[key].viewBuildings === null || access.permissions[key].viewBuildings.includes(dormBuilding))
    let result = allowed('board') && dormBuilding ? await getBoard({ userId: user.id, dormBuilding }) : null
    if (result?.board) {
      const visible = new Set(scopedFavoriteMachines(result, user, catalog).map(machine => machine.id))
      const saved = await store.get('occupancy:' + (env.BUILDING_ID || 'b1'), {})
      const occupancy = Object.fromEntries(Object.entries(saved || {}).filter(([id]) => visible.has(String(id))))
      const owners = [...new Set(Object.values(occupancy).map(row => row?.userId).filter(id => typeof id === 'string'))]
      const tasksByUser = new Map(await Promise.all(owners.map(async id => [id, await store.get('tasks:' + id, [])])))
      result = { ...result, board: applyRegisteredAvailability(result.board, { occupancy, tasksByUser }) }
    }
    const now = Date.now()
    const machines = result ? scopedFavoriteMachines(result, user, catalog).map(machine => ({ ...machine, status: machine.state })) : []
    const fullMachineById = new Map((result?.board?.floors || []).flatMap(floor => floor.machines || []).map(machine => [String(machine.id), machine]))
    const ids = new Set(machines.map(machine => machine.id))
    const rows = allowed('tasks') ? await store.get('tasks:' + user.id, []) : []
    const serverNow = new Date(now).toISOString()
    const snapshotAt = result?.board?.updatedAt
    const tasks = (Array.isArray(rows) ? rows : [])
      .filter(task => !taskLifecycle(task).archived && !task.done && !task.takenAt && !task.cancelled && !task.cancelledAt && (allowed('board') ? ids.has(String(task.machineId)) : false))
      .slice(0, 20)
      .map(task => {
        const machine = fullMachineById.get(String(task.machineId))
        const clock = resolveMachineTime(machine, { task, now, snapshotAt })
        const finishAt = clock.deadline || task.endAt || null
        const finishMs = finishAt ? Date.parse(finishAt) : NaN
        const confirmed = clock.confirmedFinished
        const pending = confirmed || (Number.isFinite(finishMs) && finishMs <= now)
        return {
          id: task.id,
          machineId: String(task.machineId),
          machineName: machine?.displayName || task.machineName || machine?.name || String(task.machineId),
          kind: task.kind === 'dryer' ? 'dryer' : 'washer',
          status: pending ? 'pending' : 'waiting',
          takeState: pending ? 'pending' : 'waiting',
          startAt: task.startAt || task.createdAt || null,
          finishAt,
          completionConfirmed: confirmed,
          timingSource: clock.source,
          timeSource: clock.source,
          timeOffsetMinutes: clock.timeOffsetMinutes,
          timeStale: clock.stale,
          note: typeof task.note === 'string' ? task.note.slice(0, 200) : '',
          useDisinfectant: task.useDisinfectant === true,
          selfCleaned: task.selfCleaned === true,
        }
      })
    return { serverNow, generatedAt: serverNow, dormBuilding, tasks, machines, nextRefreshAfterSeconds: 300 }
  }))
}
