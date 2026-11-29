import test from 'node:test'
import assert from 'node:assert/strict'
import { createBoardQuery } from '../frontend/src/boardQueryCore.js'
import { createPublicBoardReader } from '../frontend/src/publicBoardRead.js'

const endpoint = 'https://example.region.app.tcloudbase.com/public-reader'
const dorm = 'example'
const serverNow = Date.parse('2026-01-01T00:00:00Z')

function snapshot({ ageMs = 2_000, boardDorm = dorm, machineDorm = dorm, stale = false, syncFailed = false } = {}) {
  const updatedAt = new Date(serverNow - ageMs).toISOString()
  return {
    board: { updatedAt, dormBuilding: boardDorm, total: 1, floors: [{ machines: [{ dormBuilding: machineDorm }] }] },
    mapping: {},
    freshness: { updatedAt, serverNow: new Date(serverNow).toISOString(), ageSeconds: Math.floor(ageMs / 1000), stale, syncFailed },
  }
}

test('reads a fresh CloudBase snapshot anonymously and skips the normal API', async () => {
  const reader = createPublicBoardReader({
    now: () => serverNow - 2 * 3600_000,
    fetchImpl: async (url, options) => {
      assert.equal(url, `${endpoint}?route=machines&dorm=${dorm}`)
      assert.equal(options.method, 'GET')
      assert.equal(options.mode, 'cors')
      assert.equal(options.credentials, 'omit')
      assert.equal(options.cache, 'no-store')
      assert.equal(options.redirect, 'error')
      assert.equal(options.headers, undefined)
      return Response.json(snapshot())
    },
  })
  reader.configure(endpoint)
  const load = createBoardQuery(() => assert.fail('normal API should be skipped'), { readDirect: reader.read })
  assert.equal((await load({ dorm })).board.dormBuilding, dorm)
  assert.equal(load.peek(dorm).board.freshness.ageSeconds, 2)
})

test('missing discovery uses the normal API and a discovered endpoint is reused by new tabs for 30 minutes', async () => {
  const saved = new Map()
  let now = serverNow, directReads = 0, apiReads = 0
  const options = {
    now: () => now,
    getStorage: () => ({ getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) }),
    fetchImpl: async () => { directReads++; return Response.json(snapshot()) },
  }
  const first = createPublicBoardReader(options)
  const load = createBoardQuery(async (path, options) => {
    assert.equal(path, `/api/machines?dorm=${dorm}`)
    assert.equal(options.auth, false)
    apiReads++
    return snapshot()
  }, { readDirect: first.read })
  await load({ dorm })
  first.configure(endpoint)
  await load({ dorm, force: true })
  assert.equal(apiReads, 1)
  assert.equal(directReads, 1)
  assert.ok(await createPublicBoardReader(options).read(dorm))
  now += 30 * 60_000
  assert.equal(await createPublicBoardReader(options).read(dorm), null)
  first.configure(endpoint)
  assert.ok(await createPublicBoardReader(options).read(dorm))
  first.configure(undefined)
  assert.equal(await createPublicBoardReader(options).read(dorm), null)
})

test('invalid CloudBase snapshots immediately fall back to the normal API without hiding its data', async () => {
  const invalid = [
    () => Response.json(snapshot({ ageMs: 75_001 })),
    () => Response.json(snapshot({ ageMs: -1 })),
    () => Response.json(snapshot({ stale: true })),
    () => Response.json(snapshot({ syncFailed: true })),
    () => Response.json(snapshot({ boardDorm: 'other' })),
    () => Response.json(snapshot({ machineDorm: 'other' })),
    () => Response.json({ ...snapshot(), freshness: { ...snapshot().freshness, ageSeconds: 1 } }),
    () => Response.json({ ...snapshot(), board: { ...snapshot().board, total: 5 } }),
    () => new Response('not JSON', { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('<!DOCTYPE html>', { headers: { 'Content-Type': 'text/html' } }),
    () => Response.json(snapshot(), { status: 503 }),
  ]
  let attempted = 0, fallbackReads = 0
  const reader = createPublicBoardReader({ fetchImpl: async () => invalid[attempted++]() })
  reader.configure(endpoint)
  const load = createBoardQuery(async () => { fallbackReads++; return { ...snapshot(), mapping: { fromFallback: true } } }, { readDirect: reader.read })
  for (const _ of invalid) {
    const data = await load({ dorm, force: true })
    assert.deepEqual(data.board.slotMapping, { fromFallback: true })
  }
  assert.equal(attempted, invalid.length)
  assert.equal(fallbackReads, invalid.length)
})

test('the deadline includes body time and briefly skips a stalled CloudBase connection', async () => {
  let fetches = 0, readSignal, now = serverNow
  const reader = createPublicBoardReader({
    now: () => now,
    timeoutMs: 10,
    fetchImpl: async (_url, { signal }) => {
      fetches++
      readSignal = signal
      const stalled = new ReadableStream({ start: controller => signal.addEventListener('abort', () => controller.error(new Error('aborted'))) })
      return new Response(stalled, { headers: { 'Content-Type': 'application/json' } })
    },
  })
  reader.configure(endpoint)
  const load = createBoardQuery(async () => snapshot(), { readDirect: reader.read })
  assert.ok((await load({ dorm })).board)
  assert.equal(readSignal.aborted, true)
  assert.ok((await load({ dorm, force: true })).board)
  assert.equal(fetches, 1)
  now += 5_000
  assert.ok((await load({ dorm, force: true })).board)
  assert.equal(fetches, 2)
})

test('a recent CloudBase snapshot older than the one already displayed triggers a fallback read', async () => {
  const reader = createPublicBoardReader({ fetchImpl: async () => Response.json(snapshot({ ageMs: 20_000 })) })
  let fallbackReads = 0
  const load = createBoardQuery(async () => snapshot({ ageMs: 3_000 - ++fallbackReads * 1000 }), { readDirect: reader.read })
  const first = await load({ dorm })
  reader.configure(endpoint)
  const latest = await load({ dorm, force: true })
  assert.equal(fallbackReads, 2)
  assert.ok(Date.parse(latest.board.updatedAt) > Date.parse(first.board.updatedAt))
})

test('a first EdgeOne 503 recovers when the site discovers CloudBase during startup', async () => {
  let resolveDiscovery, sawEdgeFailure
  const edgeFailed = new Promise(resolve => { sawEdgeFailure = resolve })
  const reader = createPublicBoardReader({ fetchImpl: async () => Response.json(snapshot()) })
  reader.discover(new Promise(resolve => { resolveDiscovery = resolve }))
  const unavailable = Object.assign(new Error('busy'), { status: 503 })
  const load = createBoardQuery(async () => { sawEdgeFailure(); throw unavailable }, { readDirect: reader.read })

  const firstLoad = load({ dorm })
  await edgeFailed
  resolveDiscovery(endpoint)
  assert.equal((await firstLoad).board.dormBuilding, dorm)
})

test('an EdgeOne 503 can fall back to the latest scoped layout with unknown machine states', async () => {
  const data = snapshot({ syncFailed: true })
  data.freshness.errorStage = 'upstream_fetch'
  data.board.floors[0].machines[0] = { id: 'm1', displayName: '1号洗衣机', dormBuilding: dorm,
    state: 'occupied', finishAt: '2026-01-01T00:45:00Z', registrationPending: true, availabilityLabel: '登记使用中' }
  const reader = createPublicBoardReader({ fetchImpl: async () => Response.json(data) })
  reader.configure(endpoint)
  let edgeStatus = 503
  const load = createBoardQuery(async () => { throw Object.assign(new Error('EdgeOne busy'), { status: edgeStatus }) }, { readDirect: reader.read })

  const limit = await load({ dorm })
  assert.equal(limit.board.updatedAt, data.board.updatedAt)
  assert.equal(limit.freshness.errorStage, 'upstream_fetch')
  assert.equal(limit.board.freshness.layoutOnly, true)
  assert.equal(limit.board.freshness.stale, true)
  assert.equal(limit.board.unknown, 1)
  assert.equal(limit.board.occupied, 0)
  const machine = limit.board.floors[0].machines[0]
  assert.equal(machine.displayName, '1号洗衣机')
  assert.equal(machine.state, 'unknown')
  assert.equal(machine.layoutOnly, true)
  assert.equal(machine.finishAt, undefined)
  assert.equal(machine.registrationPending, undefined)
  assert.equal(machine.availabilityLabel, undefined)

  edgeStatus = 404
  await assert.rejects(load({ dorm, force: true }), { status: 404 })
})

test('a degraded layout does not replace a recent healthy board or a newer snapshot', async () => {
  let current = snapshot()
  let now = serverNow
  const reader = createPublicBoardReader({ fetchImpl: async () => Response.json(current) })
  reader.configure(endpoint)
  const unavailable = Object.assign(new Error('busy'), { status: 503 })
  const load = createBoardQuery(async () => { throw unavailable }, { readDirect: reader.read, now: () => now })
  const healthy = await load({ dorm })

  current = snapshot({ ageMs: 1000, syncFailed: true })
  await assert.rejects(load({ dorm, force: true }), unavailable)
  assert.equal(load.peek(dorm), healthy)

  now += 80_000
  current = snapshot({ ageMs: 3000, syncFailed: true })
  await assert.rejects(load({ dorm, force: true }), unavailable)
  assert.equal(load.peek(dorm), healthy)
})
