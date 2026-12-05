import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPrivateKey } from 'node:crypto'
import { createMobilePush, createMobilePushTransports, mobileNoticeData, umengMD5 } from '../packages/core/mobile-push.js'
import { mobileDigest } from '../packages/core/mobile-auth.js'
import { createMemoryStore } from '../packages/core/store.js'
import { createApp, runSync } from '../server/app.js'
import { issueToken } from '../packages/core/auth.js'

function atomicFixture(now = Date.now) {
  const records = new Map()
  return { consistency: 'linearizable', durable: true, records,
    async get(key) { const row = records.get(key); return row?.expiresAt > now() ? structuredClone({ version: row.version, value: row.value }) : null },
    async compareAndSet(key, version, value, { expiresAt }) { const row = records.get(key), current = row?.expiresAt > now() ? row : null; if ((current?.version ?? null) !== version) return false; records.set(key, { version: crypto.randomUUID(), value: structuredClone(value), expiresAt }); return true },
  }
}
test('FCM uses signed service-account OAuth and HTTPv1 data payload, and removes only UNREGISTERED tokens', async () => {
  const pair = await crypto.subtle.generateKey({ name:'RSASSA-PKCS1-v1_5', modulusLength:2048, publicExponent:new Uint8Array([1,0,1]), hash:'SHA-256' },true,['sign','verify'])
  const privateKeyDer=Buffer.from(await crypto.subtle.exportKey('pkcs8',pair.privateKey))
  const privateKeyPem=createPrivateKey({key:privateKeyDer,format:'der',type:'pkcs8'}).export({type:'pkcs8',format:'pem'}).toString()
  const account={type:'service_account',project_id:'weshirt-test',client_email:'sender@weshirt-test.iam.gserviceaccount.com',private_key:privateKeyPem}
  const calls=[]; let code='UNREGISTERED'
  const transports=createMobilePushTransports({FCM_SERVICE_ACCOUNT_JSON:JSON.stringify(account)},{fetcher:async(url,options)=>{
    calls.push({url,options})
    if(url==='https://oauth2.googleapis.com/token'){
      const body=new URLSearchParams(options.body),jwt=body.get('assertion').split('.')
      assert.equal(body.get('grant_type'),'urn:ietf:params:oauth:grant-type:jwt-bearer')
      const claims=JSON.parse(Buffer.from(jwt[1],'base64url'));assert.equal(claims.aud,url);assert.equal(claims.scope,'https://www.googleapis.com/auth/firebase.messaging')
      assert.equal(await crypto.subtle.verify('RSASSA-PKCS1-v1_5',pair.publicKey,Buffer.from(jwt[2],'base64url'),new TextEncoder().encode(jwt[0]+'.'+jwt[1])),true)
      return new Response(JSON.stringify({access_token:'private-oauth-access',expires_in:3600}),{status:200})
    }
    assert.equal(url,'https://fcm.googleapis.com/v1/projects/weshirt-test/messages:send');assert.equal(options.headers.authorization,'Bearer private-oauth-access');assert.equal(options.redirect,'error')
    const payload=JSON.parse(options.body);assert.equal(payload.message.token,'device-token');assert.equal(payload.message.notification,undefined);assert.equal(payload.message.android.restricted_package_name,'com.laoke.weshirt')
    return new Response(JSON.stringify({error:{details:[{'@type':'type.googleapis.com/google.firebase.fcm.v1.FcmError',errorCode:code}]}}),{status:400})
  }})
  const data=await mobileNoticeData({type:'mention',title:'有人@你',text:'打开查看',noticeId:'cm_test'})
  assert.equal((await transports.fcm('device-token',data)).gone,true)
  code='INVALID_ARGUMENT';assert.equal((await transports.fcm('device-token',data)).gone,false)
  assert.equal(calls.filter(call=>call.url.includes('oauth2')).length,1)
})
test('U-Push checksums exact HTTPS request bytes and sends only standard custom data', async () => {
  for(const input of ['', 'abc', '中文消息', 'A'.repeat(1000)])assert.equal(umengMD5(input),createHash('md5').update(input).digest('hex'))
  // Public fixture only. MD5 here independently checks the provider's mandated wire format.
  const checksumFixture='b'.repeat(32)
  const env={UMENG_PUSH_APP_KEY:'a'.repeat(24),UMENG_PUSH_MASTER_SECRET:checksumFixture}
  let posted
  const transports=createMobilePushTransports(env,{fetcher:async(url,options)=>{
    const parsed=new URL(url);assert.equal(parsed.origin,'https://msgapi.umeng.com')
    assert.equal(parsed.searchParams.get('sign'),createHash('md5').update('POST'+'https://msgapi.umeng.com/api/send'+options.body+checksumFixture).digest('hex'))
    posted=JSON.parse(options.body)
    return new Response('{"ret":"SUCCESS","data":{"msg_id":"provider_id"}}',{status:200})
  }})
  const data=await mobileNoticeData({type:'pickup',nativeEventKey:'pickup_one',title:'好友代取',text:'打开应用查看'})
  assert.equal((await transports.upush('umeng-device-token',data)).ok,true)
  assert.deepEqual(posted.payload,{display_type:'message',body:{custom:data}})
  assert.deepEqual(Object.keys(posted).sort(),['appkey','category','device_tokens','payload','production_mode','timestamp','type'])
  assert.equal(posted.device_tokens,'umeng-device-token');assert.equal(posted.type,'unicast')
  assert.deepEqual(Object.keys(createMobilePushTransports({})),[])
})

test('task and queue payloads identify the exact local timer cycle without treating estimates as confirmed completion', async () => {
  const finishAt = new Date(Date.now() + 180000).toISOString()
  const task = await mobileNoticeData({ taskId: 'task_native', finishAt, nativeKind: 'ESTIMATED_END' })
  assert.equal(task.taskId, 'task_native'); assert.equal(task.finishAt, finishAt); assert.equal(task.serverConfirmed, 'false')
  const queue = await mobileNoticeData({ type: 'queue', reservationId: 'reservation_native', phase: 'lead', finishAt })
  assert.equal(queue.taskId, 'queue:reservation_native'); assert.equal(queue.kind, 'QUEUE_THREE_MINUTES'); assert.equal(queue.finishAt, finishAt)
  const ended = await mobileNoticeData({ type: 'queue', reservationId: 'reservation_native', phase: 'end', confirmed: true, finishAt })
  assert.equal(ended.kind, 'TASK_FINISHED'); assert.equal(ended.serverConfirmed, 'true')
})
async function fixture(transports){
  let at=Date.now()
  const store=createMemoryStore(),atomicStore=atomicFixture(()=>at),env={MOBILE_PUSH_ENABLED:'true'}
  await store.put('user:u_push',{id:'u_push',dormBuilding:'guiyuan'})
  const options={store,env,atomicStore,transports,now:()=>at},push=createMobilePush(options),id='installation_native_push'
  await push.register('u_push',id)
  await atomicStore.compareAndSet('mobile:installation:'+id,null,{userId:'u_push',installationId:id,provider:'fcm',token:'private-token',notificationsEnabled:true},{expiresAt:at+86400000})
  return {store,atomicStore,push,options,id,advance(ms){at+=ms}}
}
test('registration wake contains only routing identifiers and respects installed opt-in', async()=>{
  const messages=[]
  const fixtureData=await fixture({fcm:async(_token,data)=>{messages.push(data);return {ok:true}}})
  const {store,push,atomicStore,id}=fixtureData
  const taskId='t_registration_test'
  const event={nativeKind:'TASK_REGISTERED',nativeEventKey:`task-registered:${taskId}`,taskId,title:'unused',text:'unused'}
  await store.put('tasks:u_push',[{id:taskId,done:false}])
  assert.equal((await push.notify('u_push',event)).ok,true)
  assert.deepEqual(messages,[await mobileNoticeData(event)])
  assert.deepEqual(Object.keys(messages[0]).sort(),['eventId','kind','revision','taskId'])
  await push.notify('u_push',event)
  const deviceKey=`mobile:installation:${id}`
  const device=await atomicStore.get(deviceKey)
  await atomicStore.compareAndSet(deviceKey,device.version,{...device.value,notificationsEnabled:false},{expiresAt:Date.now()+86400000})
  await push.notify('u_push',{...event,nativeEventKey:'task-registered:disabled'})
  assert.equal(messages.length,1)
})
test('native outbox retries independently, deduplicates events across workers and never double-routes a device', async()=>{
  const calls=[];let success=false
  const transports={fcm:async(token,data)=>{calls.push({provider:'fcm',token,data});return {ok:success}},upush:async()=>{calls.push({provider:'upush'});return {ok:true}}}
  const f=await fixture(transports),notice={nativeEventKey:'stable_event',title:'洗衣提醒',text:'打开查看'}
  const first=await f.push.notify('u_push',notice);assert.equal(first.queued,true);assert.equal(first.ok,false);assert.equal(calls.length,1)
  await f.push.notify('u_push',notice);assert.equal(calls.length,1)
  success=true;f.advance(61000)
  await Promise.all([f.push.drain(),createMobilePush(f.options).drain()])
  assert.equal(calls.length,2);assert.equal(calls[0].data.eventId,calls[1].data.eventId);assert.equal(calls.every(call=>call.provider==='fcm'),true)
  await f.push.notify('u_push',notice);assert.equal(calls.length,2)
  const row=await f.atomicStore.get('mobile:installation-index:u_push')
  assert.equal(row.value.outbox[0].deliveries[f.id].state,'sent')
  assert.ok(!JSON.stringify(row).includes('private-token'))
})
test('unregistered and disabled installations stop retries and are removed from the user index',async()=>{
  let calls=0
  const f=await fixture({fcm:async()=>{calls++;return {ok:false,gone:true}}})
  await f.push.notify('u_push',{nativeEventKey:'gone_one',title:'提醒'})
  assert.equal((await f.atomicStore.get('mobile:installation:'+f.id)).value.token,null)
  assert.deepEqual((await f.atomicStore.get('mobile:installation-index:u_push')).value.installations,[])
  f.advance(61000);await f.push.drain();assert.equal(calls,1)
})
test('a queued mention is suppressed if building access changes before retry',async()=>{
  let calls=0
  const f=await fixture({fcm:async()=>{calls++;return {ok:false}}})
  await f.store.put('community-notices:u_push',[{id:'cm_private',messageId:'message_private'}])
  await f.store.put('messages:b1',[{id:'message_private',channel:'guiyuan'}])
  await f.push.notify('u_push',{type:'mention',channel:'guiyuan',noticeId:'cm_private',title:'有人@你',text:'私密频道'})
  assert.equal(calls,1)
  await f.store.put('user:u_push',{id:'u_push',dormBuilding:'liuyuan'})
  f.advance(61000);await f.push.drain();assert.equal(calls,1)
  assert.equal((await f.atomicStore.get('mobile:installation-index:u_push')).value.outbox[0].deliveries[f.id].state,'suppressed')
})

test('terminal retries release outbox capacity and old revisions cannot replace a newer notification', async () => {
  let calls = 0, success = false
  const f = await fixture({ fcm: async () => { calls++; return { ok: success } } })
  await f.push.notify('u_push', { nativeEventKey: 'exhausted_event', title: '提醒' })
  for (const delay of [61000, 121000, 241000]) { f.advance(delay); await f.push.drain() }
  const key = 'mobile:installation-index:u_push', row = await f.atomicStore.get(key)
  assert.equal(calls, 4); assert.equal(row.value.outbox[0].deliveries[f.id].state, 'failed')
  const failed = row.value.outbox[0]
  await f.atomicStore.compareAndSet(key, row.version, { ...row.value, outbox: Array.from({ length: 20 }, (_, index) => ({ ...failed, data: { ...failed.data, eventId: 'failed_' + index } })) }, { expiresAt: Date.now() + 86400000 })
  success = true
  assert.equal((await f.push.notify('u_push', { nativeEventKey: 'latest_event', revision: 2, title: '最新消息' })).ok, true)
  await f.push.notify('u_push', { nativeEventKey: 'latest_event', revision: 1, title: '旧消息' })
  assert.equal(calls, 5)
  assert.equal((await f.atomicStore.get(key)).value.outbox.length, 20)
})

test('disabling account notifications permanently suppresses old queued content', async () => {
  let calls = 0
  const f = await fixture({ fcm: async () => { calls++; return { ok: false } } })
  await f.push.notify('u_push', { nativeEventKey: 'before_optout', text: '旧提醒' })
  await f.store.put('user:u_push', { id: 'u_push', dormBuilding: 'guiyuan', notifyOn: false })
  f.advance(61000); await f.push.drain()
  await f.store.put('user:u_push', { id: 'u_push', dormBuilding: 'guiyuan', notifyOn: true })
  f.advance(61000); await f.push.drain()
  assert.equal(calls, 1)
  assert.equal((await f.atomicStore.get('mobile:installation-index:u_push')).value.outbox[0].deliveries[f.id].state, 'suppressed')
})

test('a newer revision suppresses an older retry before dispatching the latest content', async () => {
  const revisions = []; let success = false
  const f = await fixture({ fcm: async (_token, data) => { revisions.push(data.revision); return { ok: success } } })
  await f.push.notify('u_push', { nativeEventKey: 'versioned_notice', revision: 1, text: '旧内容' })
  success = true; f.advance(61000)
  await f.push.notify('u_push', { nativeEventKey: 'versioned_notice', revision: 2, text: '更新内容' })
  assert.deepEqual(revisions, ['1', '2'])
  assert.equal((await f.atomicStore.get('mobile:installation-index:u_push')).value.outbox[0].deliveries[f.id].state, 'suppressed')
})

test('scheduler pruning cannot lose a concurrently re-registered user', async () => {
  const f = await fixture({ fcm: async () => ({ ok: true }) })
  await f.push.remove('u_push', f.id)
  const compare = f.atomicStore.compareAndSet.bind(f.atomicStore)
  let inject = true
  f.atomicStore.compareAndSet = async (key, version, value, options) => {
    if (key === 'mobile:push-users:global' && inject) {
      inject = false
      await createMobilePush(f.options).register('u_push', f.id, 'replacement_session')
    }
    return compare(key, version, value, options)
  }
  await f.push.drain()
  assert.deepEqual((await f.atomicStore.get('mobile:push-users:global')).value.users, ['u_push'])
  assert.deepEqual((await f.atomicStore.get('mobile:installation-index:u_push')).value.installations, [f.id])
  await f.push.remove('u_push', f.id)
  await f.push.drain()
  assert.deepEqual((await f.atomicStore.get('mobile:push-users:global')).value.users, [])
})
test('actual configured transports enable capability discovery and registration creates an atomic user device index',async()=>{
  const store=createMemoryStore(),atomicStore=atomicFixture(),env={AUTH_SECRET:'native-api-test-secret-at-least-sixteen',MOBILE_PUSH_ENABLED:'true'}
  await store.put('user:u_push',{id:'u_push',dormBuilding:'guiyuan'})
  const app=createApp({store,env,mobile:{atomicStore,pushTransports:{upush:async()=>({ok:true})}}}),token=await issueToken('u_push',env.AUTH_SECRET)
  const config=await(await app.request('/api/mobile/config')).json();assert.deepEqual(config.push,{registrationEnabled:true,providers:['upush']})
  const response=await app.request('/api/mobile/installations/installation_native_push',{method:'PUT',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({provider:'upush',token:'private-device-token',notificationsEnabled:true,appVersion:'0.1.1'})})
  assert.equal(response.status,200);assert.deepEqual((await atomicStore.get('mobile:installation-index:u_push')).value.installations,['installation_native_push'])
  assert.equal(JSON.stringify(await response.json()).includes('private-device-token'),false)
})
test('pickup route reaches the configured native sender even without a DingTalk account',async()=>{
  const store=createMemoryStore(),atomicStore=atomicFixture(),env={AUTH_SECRET:'native-api-test-secret-at-least-sixteen',MOBILE_PUSH_ENABLED:'true'}
  await store.put('user:u_owner',{id:'u_owner',nick:'甲',dormBuilding:'guiyuan'})
  await store.put('user:u_friend',{id:'u_friend',nick:'乙',dormBuilding:'guiyuan'})
  await store.put('social:friends:u_owner',[{userId:'u_friend'}]);await store.put('social:friends:u_friend',[{userId:'u_owner'}])
  await store.put('tasks:u_owner',[{id:'task_pickup',machineId:'machine_one',endAt:new Date(Date.now()+60000).toISOString()}])
  const events=[],transports={fcm:async(_token,data)=>{events.push(data);return {ok:true}}}
  const push=createMobilePush({store,env,atomicStore,transports})
  await push.register('u_friend','installation_friend')
  await atomicStore.compareAndSet('mobile:installation:installation_friend',null,{userId:'u_friend',provider:'fcm',token:'private-friend-token',notificationsEnabled:true},{expiresAt:Date.now()+86400000})
  const app=createApp({store,env,mobile:{atomicStore,pushTransports:transports}}),token=await issueToken('u_owner',env.AUTH_SECRET)
  const result=await app.request('/api/social/pickup',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({friendId:'u_friend',taskId:'task_pickup'})})
  assert.equal(result.status,200)
  assert.equal(events.length,1);assert.equal(events[0].kind,'PICKUP_REQUEST');assert.equal(events[0].revision,'1')
})

test('APNs provider receives pushEnvironment context in deliver and testInstallation, and Live Activity deduplicates updates and cleans up on end', async () => {
  let at = 1764920000_000
  const store = createMemoryStore(), atomicStore = atomicFixture(() => at)
  await store.put('user:u_ios', { id: 'u_ios', dormBuilding: 'guiyuan' })
  await store.put('tasks:u_ios', [{ id: 't_ios_1', done: false }])
  const apnsCalls = [], laCalls = []
  const push = createMobilePush({
    store,
    env: { MOBILE_PUSH_ENABLED: 'true' },
    atomicStore,
    now: () => at,
    transports: {
      apns: async (token, data, ctx) => { apnsCalls.push({ token, data, ctx }); return { ok: true } },
      apnsLiveActivity: async (token, spec, ctx) => { laCalls.push({ token, spec, ctx }); return { ok: true } },
    },
  })
  assert.deepEqual(push.providers, ['apns'])
  assert.equal(push.liveActivityEnabled, true)

  const inst = 'installation_ios_alpha01'
  await push.register('u_ios', inst, 'sess_1')
  await atomicStore.compareAndSet('mobile:installation:' + inst, null, {
    userId: 'u_ios', installationId: inst, sessionId: 'sess_1',
    provider: 'apns', token: 'a'.repeat(64), pushEnvironment: 'sandbox',
    liveActivityPushToStartToken: 'b'.repeat(64), notificationsEnabled: true,
  }, { expiresAt: at + 86400000 })

  const notifyRes = await push.notify('u_ios', { nativeKind: 'ANNOUNCEMENT', nativeEventKey: 'ios_env_check', title: '测试', text: '正文' })
  assert.equal(notifyRes.ok, true)
  assert.equal(apnsCalls[0].ctx.environment, 'sandbox')

  const testRes = await push.testInstallation('u_ios', inst, 'sess_1', async () => {})
  assert.equal(testRes.accepted, true)
  assert.equal(testRes.provider, 'apns')
  assert.equal(apnsCalls[1].ctx.environment, 'sandbox')

  await push.startLiveActivity('u_ios', {
    attributes: { taskId: 't_ios_1', machineId: '1F-01', machineName: '桂园 1 号机', kind: 'washer', dormBuilding: 'guiyuan' },
    contentState: { phase: 'running', startAtEpoch: 1764918000, endAtEpoch: 1764919800, completionConfirmed: false, timingSource: 'upstream', timeOffsetMinutes: 0, updatedAtEpoch: 1764918000 },
    alert: { title: '洗衣已开始', body: '预计 30 分钟后完成' },
  })
  assert.equal(laCalls.length, 1)
  assert.equal(laCalls[0].token, 'b'.repeat(64))
  assert.equal(laCalls[0].spec.event, 'start')

  await push.registerLiveActivity('u_ios', 't_ios_1', { installationId: inst, activityToken: 'c'.repeat(64), pushEnvironment: 'sandbox' })
  const state1 = { phase: 'running', startAtEpoch: 1764918000, endAtEpoch: 1764919920, completionConfirmed: false, timingSource: 'upstream', timeOffsetMinutes: 2, updatedAtEpoch: 1764918060 }
  await push.updateLiveActivity('u_ios', 't_ios_1', state1)
  await push.updateLiveActivity('u_ios', 't_ios_1', { ...state1, updatedAtEpoch: 1764918120 })
  assert.equal(laCalls.filter(c => c.spec.event === 'update').length, 1)

  await push.endLiveActivity('u_ios', 't_ios_1', { ...state1, phase: 'completed', completionConfirmed: true })
  assert.equal(laCalls.at(-1).spec.event, 'end')
  const remaining = await atomicStore.get('mobile:live-activity:u_ios:t_ios_1')
  assert.deepEqual(remaining?.value?.entries || [], [])
})

test('mobile routes expose platforms.ios config, register APNs installation, and bind/unbind live activity tokens', async () => {
  const store = createMemoryStore(), atomicStore = atomicFixture()
  await store.put('user:u_ios_r', { id: 'u_ios_r', dingUnionId: 'u_ios_union', dingUserId: 'ding_ios_r', nick: '果果同学', dormBuilding: 'guiyuan' })
  await store.put('userByUnionId:u_ios_union', 'u_ios_r')
  await store.put('tasks:u_ios_r', [{ id: 't_la_1', machineId: '1F-01', startAt: new Date().toISOString(), endAt: new Date(Date.now() + 600000).toISOString(), done: false }])
  const app = createApp({
    store,
    env: {
      AUTH_SECRET: 'unit-test-secret-long-enough-1234',
      MOBILE_AUTH_ENABLED: 'true',
      MOBILE_PUSH_ENABLED: 'true',
      DINGTALK_MOBILE_CLIENT_ID: 'native-client',
      DINGTALK_MOBILE_CLIENT_SECRET: 'native-secret-long-enough',
      DINGTALK_MOBILE_REDIRECT_URI: 'https://weshirt.example.org/auth/ios-callback',
      APNS_ALLOW_SANDBOX: 'true',
    },
    mobile: {
      atomicStore,
      identityProvider: { async exchange() { return { unionId: 'u_ios_union' } } },
      pushTransports: {
        apns: async () => ({ ok: true }),
        apnsLiveActivity: async () => ({ ok: true }),
      },
    },
  })

  const cfgRes = await app.request('/api/mobile/config?platform=ios')
  assert.equal(cfgRes.status, 200)
  const cfg = await cfgRes.json()
  assert.equal(cfg.platforms.ios.bundleId, 'com.laoke.weshirt')
  assert.equal(cfg.platforms.ios.authEnabled, true)
  assert.deepEqual(cfg.platforms.ios.pushProviders, ['apns'])
  assert.equal(cfg.platforms.ios.liveActivityEnabled, true)

  const inst = 'installation_ios_route01', state = 'state_ios_route_000001', verifier = 'V'.repeat(64)
  const ch = await (await app.request('/api/mobile/auth/challenge', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installationId: inst, state, codeChallenge: await mobileDigest(verifier), platform: 'ios', bundleId: 'com.laoke.weshirt' }),
  })).json()
  const session = await (await app.request('/api/mobile/auth/exchange', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId: ch.challengeId, state, codeVerifier: verifier, authCode: 'code_ios' }),
  })).json()

  const putInst = await app.request(`/api/mobile/installations/${inst}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
    body: JSON.stringify({
      provider: 'apns', token: 'a'.repeat(64), notificationsEnabled: true, appVersion: '0.1.0',
      platform: 'ios', pushEnvironment: 'sandbox', liveActivityPushToStartToken: 'b'.repeat(64),
    }),
  })
  assert.equal(putInst.status, 200)
  const instBody = await putInst.json()
  assert.equal(instBody.installation.provider, 'apns')
  assert.equal(instBody.installation.pushEnvironment, 'sandbox')
  assert.equal(instBody.installation.liveActivityPushToStartRegistered, true)
  assert.equal(JSON.stringify(instBody).includes('a'.repeat(64)), false)
  assert.equal(JSON.stringify(instBody).includes('b'.repeat(64)), false)

  const putLa = await app.request('/api/mobile/live-activities/t_la_1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
    body: JSON.stringify({ installationId: inst, activityToken: 'c'.repeat(64), pushEnvironment: 'sandbox' }),
  })
  assert.equal(putLa.status, 200)

  const wrongInst = await app.request('/api/mobile/live-activities/t_la_1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
    body: JSON.stringify({ installationId: 'installation_other_99999', activityToken: 'c'.repeat(64), pushEnvironment: 'sandbox' }),
  })
  assert.equal(wrongInst.status, 403)

  const delLa = await app.request(`/api/mobile/live-activities/t_la_1?installationId=${inst}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${session.accessToken}` },
  })
  assert.equal(delLa.status, 200)
})

test('task register starts live activity, runSync updates it within post-commit budget, and take/delete end it', async () => {
  const store = createMemoryStore(), atomicStore = atomicFixture()
  const now = Date.now()
  await store.put('operations:config', { broadcast: { enabled: false } })
  await store.put('user:u_la', { id: 'u_la', dingUnionId: 'la_union', dingUserId: 'ding_la', nick: '林同学', dormBuilding: 'guiyuan' })
  await store.put('userByUnionId:la_union', 'u_la')
  await store.put('mapping:b1', { mapping: { '1': '1F-01', '2': '1F-02' } })
  await store.put('machines:b1', {
    board: {
      updatedAt: new Date(now).toISOString(),
      floors: [{
        code: '1F',
        machines: [
          { id: '1F-01', name: '1号机', displayName: '桂园 1 号洗衣机', kind: 'washer', state: 'idle', dormBuilding: 'guiyuan' },
          { id: '1F-02', name: '2号机', displayName: '桂园 2 号洗衣机', kind: 'washer', state: 'idle', dormBuilding: 'guiyuan' },
        ],
      }],
    },
  })
  const laEvents = []
  const env = {
    AUTH_SECRET: 'unit-test-secret-long-enough-1234',
    MOBILE_AUTH_ENABLED: 'true',
    MOBILE_PUSH_ENABLED: 'true',
    DINGTALK_MOBILE_CLIENT_ID: 'native-client',
    DINGTALK_MOBILE_CLIENT_SECRET: 'native-secret-long-enough',
    DINGTALK_MOBILE_REDIRECT_URI: 'https://weshirt.example.org/auth/ios-callback',
    APNS_ALLOW_SANDBOX: 'true',
    BUILDING_ID: 'b1',
  }
  const pushTransports = {
    apns: async () => ({ ok: true }),
    apnsLiveActivity: async (_token, spec) => { laEvents.push(spec); return { ok: true } },
  }
  const app = createApp({ store, env, mobile: { atomicStore, pushTransports } })
  const push = createMobilePush({ store, env, atomicStore, transports: pushTransports })
  await push.register('u_la', 'inst_other_ios_001', 'sess_other')
  await atomicStore.compareAndSet('mobile:installation:inst_other_ios_001', null, {
    userId: 'u_la', installationId: 'inst_other_ios_001', sessionId: 'sess_other',
    provider: 'apns', token: 'a'.repeat(64), pushEnvironment: 'sandbox',
    liveActivityPushToStartToken: 'b'.repeat(64), notificationsEnabled: true,
  }, { expiresAt: now + 86400000 })

  const token = await issueToken('u_la', env.AUTH_SECRET)
  const regRes = await app.request('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ machineId: '1F-01', minutes: 20 }),
  })
  assert.equal(regRes.status, 200)
  const { task } = await regRes.json()
  assert.equal(laEvents.some(e => e.event === 'start' && e.attributes?.taskId === task.id), true)

  await push.registerLiveActivity('u_la', task.id, { installationId: 'inst_other_ios_001', activityToken: 'c'.repeat(64), pushEnvironment: 'sandbox' })
  await runSync(env, store, {
    raws: [
      { id: '1F-01', name: '1号机', state: 'occupied', leftMin: 18, finishAt: new Date(now + 18 * 60000).toISOString() },
      { id: '1F-02', name: '2号机', state: 'idle' },
    ],
    mobileAtomicStore: atomicStore,
    mobilePushTransports: pushTransports,
  })
  assert.equal(laEvents.some(e => e.event === 'update' && e.contentState?.phase === 'running'), true)

  const takeRes = await app.request(`/api/tasks/${task.id}/take`, { method: 'POST', headers: { authorization: 'Bearer ' + token } })
  assert.equal(takeRes.status, 200)
  assert.equal(laEvents.filter(e => e.event === 'end').length, 1)

  const reg2 = await (await app.request('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ machineId: '1F-02', minutes: 25 }),
  })).json()
  await push.registerLiveActivity('u_la', reg2.task.id, { installationId: 'inst_other_ios_001', activityToken: 'd'.repeat(64), pushEnvironment: 'sandbox' })
  const delRes = await app.request(`/api/tasks/${reg2.task.id}`, { method: 'DELETE', headers: { authorization: 'Bearer ' + token } })
  assert.equal(delRes.status, 200)
  assert.equal(laEvents.filter(e => e.event === 'end').length, 2)
})
