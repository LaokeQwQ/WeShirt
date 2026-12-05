import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDemoVideo } from '../tools/vps/demo-video.mjs'

const origin = 'https://laundry.example.org'
const endpoint = '/api/public-demo/play'
const video = '/media/demo/weshirt.mp4'
const limits = {
  ticketsPerIp: 2, ticketsGlobal: 4, requestsPerIp: 20, requestsGlobal: 40,
  activePerIp: 1, activeGlobal: 2, bytesPerIp: 12, bytesGlobal: 24,
}

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'weshirt-demo-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'example.mp4')
  await writeFile(file, '0123456789')
  let time = Date.parse('2026-01-01T00:00:00Z')
  const handler = createDemoVideo({ origin, secret: 'fixture-only-secret', file, now: () => time, speed: 1_000_000, limits, ...options })
  const send = (path, init, { ip = '192.0.2.1', peer = '127.0.0.1' } = {}) => handler(
    new Request(origin + path, { ...init, headers: { 'X-Forwarded-For': ip, 'Sec-Fetch-Site': 'same-origin', ...init?.headers } }),
    { incoming: { socket: { remoteAddress: peer } } },
  )
  const ticket = (peer) => send(endpoint, { method: 'POST', headers: { Origin: origin } }, peer)
  return { send, ticket, advance: amount => { time += amount } }
}

const cookie = response => response.headers.get('set-cookie').split(';')[0]

test('video is private to a short same-origin playback granted by the download page', async t => {
  const { send, ticket, advance } = await fixture(t)
  assert.equal((await send(video)).status, 403)
  assert.equal((await send(endpoint, { method: 'POST', headers: { Origin: 'https://other.example.org' } })).status, 403)
  assert.equal((await send(endpoint, { method: 'POST', headers: { Origin: origin, 'Content-Length': '1' }, body: 'x' })).status, 400)
  assert.equal((await ticket({ peer: '192.0.2.1' })).status, 403)
  assert.equal((await ticket({ ip: '192.0.2.1, 192.0.2.2' })).status, 403)
  const response = await ticket()
  assert.deepEqual(await response.json(), { url: video })
  assert.match(response.headers.get('set-cookie'), /Secure; HttpOnly; SameSite=Strict/)
  const headers = { Cookie: cookie(response), Range: 'bytes=0-1' }
  assert.equal((await send(video, { headers }, { ip: '192.0.2.2' })).status, 403)
  assert.equal((await send(video, { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
  const data = await send(video, { headers })
  assert.equal(data.status, 206)
  assert.equal(data.headers.get('content-range'), 'bytes 0-1/10')
  assert.equal(data.headers.get('cache-control'), 'private, no-store, no-transform')
  assert.equal(await data.text(), '01')
  advance(20 * 60_000)
  assert.equal((await send(video, { headers })).status, 403)
})

test('supports seeking, rejects invalid ranges and limits handshakes', async t => {
  const { send, ticket, advance } = await fixture(t)
  const authorization = cookie(await ticket())
  const clip = range => send(video, { headers: { Cookie: authorization, Range: range } })
  const head = await send(video, { method: 'HEAD', headers: { Cookie: authorization } })
  assert.equal(head.headers.get('content-length'), '10')
  assert.equal(head.body, null)
  assert.equal(await (await clip('bytes=-3')).text(), '789')
  assert.equal(await (await clip('bytes=8-999')).text(), '89')
  for (const invalid of ['bytes=10-', 'bytes=4-2', 'bytes=0-0,2-4', 'bytes=-0']) assert.equal((await clip(invalid)).status, 416)
  assert.equal((await ticket()).status, 200)
  assert.equal((await ticket()).status, 429)
  advance(10 * 60_000)
  assert.equal((await ticket()).status, 200)
})

test('parallel and repeated streams are bounded and cancellation releases capacity', async t => {
  const { send, ticket } = await fixture(t)
  const headers = { Cookie: cookie(await ticket()) }
  const opened = await send(video, { headers })
  assert.equal(opened.status, 200)
  assert.equal((await send(video, { headers })).status, 429)
  await opened.body.cancel()
  assert.equal(await (await send(video, { headers: { ...headers, Range: 'bytes=0-0' } })).text(), '0')
  assert.equal(await (await send(video, { headers })).text(), '0123456789')
  assert.equal(await (await send(video, { headers: { ...headers, Range: 'bytes=0-0' } })).text(), '0')
  assert.equal((await send(video, { headers })).status, 429)
})

test('missing production video does not expose a file path or mint a grant', async t => {
  const { ticket } = await fixture(t, { file: '' })
  const response = await ticket()
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('set-cookie'), null)
  assert.equal((await response.json()).error.code, 'demo_unavailable')
})
