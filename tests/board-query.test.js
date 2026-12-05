import test from 'node:test'
import assert from 'node:assert/strict'
import { createBoardQuery, boardAgeMinutes, formatStaleAge } from '../frontend/src/boardQueryCore.js'
import { filterDormFloors, normalizeDormBuilding } from '../packages/core/buildings.js'

const response = () => ({ board: { floors: [{ code: '1', machines: [{ id: 'm1', name: '桂园1号机' }] }] }, mapping: { D1: 'alias' } })

test('a stale edge read cannot replace a newer snapshot after a forced refresh', async () => {
  let revision = 2
  const load = createBoardQuery(async (_path, options) => {
    assert.equal(options.headers['Cache-Control'], 'no-cache')
    return { ...response(), board: { ...response().board, updatedAt: `2026-01-01T00:0${revision}:00Z` } }
  })
  const fresh = await load(); revision = 1
  assert.equal(await load({ force: true }), fresh)
  revision = 3
  assert.notEqual(await load({ force: true }), fresh)
})

test('freshness ages using server age plus elapsed time even if the phone clock has a large offset', async () => {
  let now = 10000
  const load = createBoardQuery(async () => ({ ...response(), freshness: { ageSeconds: 119, serverNow: '2026-01-01T00:00:00Z' } }), { now: () => now })
  const result = await load()
  assert.equal(boardAgeMinutes(result.board, now), 1)
  now += 62000
  assert.equal(boardAgeMinutes(result.board, now), 3)
})

test('并发看板查询和强制刷新共用在途请求，短期路由切换复用缓存', async () => {
  let calls = 0
  let release
  const load = createBoardQuery(async () => { calls++; await new Promise((resolve) => { release = resolve }); return response() })
  const first = load()
  const second = load({ force: true })
  assert.equal(first, second)
  await Promise.resolve()
  release()
  const data = await first
  assert.equal((await load()), data)
  assert.equal(calls, 1)
  assert.deepEqual(data.board.slotMapping, { D1: 'alias' })
})

test('pickup invalidation bypasses the mirror and reuses the new result for a pending old read', async () => {
  let finishOld, oldStarted, newReads = 0
  const started = new Promise(resolve => { oldStarted = resolve })
  const result = (suspectedUncollected) => {
    const data = response()
    data.board.dormBuilding = 'guiyuan'
    data.board.updatedAt = '2026-01-01T00:00:00Z'
    data.board.floors[0].machines[0].suspectedUncollected = suspectedUncollected
    return data
  }
  const load = createBoardQuery(async () => { newReads++; return result(false) }, {
    readDirect: async () => {
      oldStarted()
      await new Promise(resolve => { finishOld = resolve })
      return result(true)
    },
  })
  const stale = load({ dorm: 'guiyuan' })
  await started
  let refreshed
  const unsubscribe = load.onInvalidate(() => { refreshed = load({ dorm: 'guiyuan' }) })
  load.invalidate()
  const fresh = await refreshed
  finishOld()
  assert.equal(await stale, fresh)
  assert.equal(load.peek('guiyuan'), fresh)
  assert.equal(fresh.board.floors[0].machines[0].suspectedUncollected, false)
  assert.equal(newReads, 1)
  unsubscribe()
})

test('查询失败短暂退避，用户手动重试可以恢复', async () => {
  let calls = 0
  const load = createBoardQuery(async () => { calls++; if (calls === 1) throw new Error('offline'); return response() })
  await assert.rejects(load(), /offline/)
  await assert.rejects(load(), /offline/)
  assert.equal(calls, 1)
  assert.ok((await load({ force: true })).board)
  assert.equal(calls, 2)
})

test('过期缓存重新读取，不将残缺响应缓存成空看板', async () => {
  let now = 10000
  let calls = 0
  const load = createBoardQuery(async () => { calls++; return calls === 2 ? {} : response() }, { now: () => now })
  await load()
  now += 6000
  await assert.rejects(load(), /格式异常/)
  now += 6000
  await load()
  assert.equal(calls, 3)
})

test('楼栋看板切换可立即读取本楼快照，同时重新请求过期数据', async () => {
  let now = 10000
  let calls = 0
  let release
  const load = createBoardQuery(async () => {
    const revision = ++calls
    if (revision === 2) await new Promise((resolve) => { release = resolve })
    return { board: { floors: [], dormBuilding: 'guiyuan', updatedAt: `2026-01-01T00:0${revision}:00Z` } }
  }, { now: () => now })
  const first = await load({ dorm: 'guiyuan' })
  now += 6000
  const refresh = load({ dorm: 'guiyuan' })
  assert.equal(load.peek('guiyuan'), first)
  assert.equal(load.peek('liuyuan'), null)
  await Promise.resolve()
  release()
  const updated = await refresh
  assert.equal(load.peek('guiyuan'), updated)
  assert.notEqual(load.peek('guiyuan'), first)
})

test('住宿楼筛选尊重已绑定桂园的别名，避免跨楼重复和错误机位', () => {
  const board = { slotMapping: { D1: 'alias' }, floors: [{ code: '1', machines: [
    { id: 'alias', name: '柳园西' }, { id: 'l1', name: '柳园1号机' },
    { id: 'g1', name: '桂园1号机' }, { id: 'x', name: '未知设备' },
  ] }] }
  assert.deepEqual(filterDormFloors(board, 'guiyuan')[0].machines.map((m) => m.id), ['alias', 'g1'])
  assert.deepEqual(filterDormFloors(board, 'liuyuan')[0].machines.map((m) => m.id), ['l1'])
  assert.deepEqual(filterDormFloors(board, ''), [])
  assert.deepEqual(filterDormFloors(board, 'meiyuan'), [])
  assert.equal(normalizeDormBuilding('b1'), null)
})

test('formatStaleAge formats minutes, hours and days cleanly for stale snapshot banners', () => {
  assert.equal(formatStaleAge(0), '0 分钟')
  assert.equal(formatStaleAge(45), '45 分钟')
  assert.equal(formatStaleAge(60), '1 小时')
  assert.equal(formatStaleAge(966), '16 小时 6 分钟')
  assert.equal(formatStaleAge(1440), '1 天')
  assert.equal(formatStaleAge(1560), '1 天 2 小时')
})
