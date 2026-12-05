import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

const mediaPath = '/media/demo/weshirt.mp4'
const ticketPath = '/api/public-demo/play'
const cookieName = '__Secure-weshirt-demo'
const ticketTtl = 20 * 60
const chunkBytes = 64 * 1024
const bytesPerSecond = 512 * 1024
const defaults = {
  ticketsPerIp: 6, ticketsGlobal: 90, requestsPerIp: 64, requestsGlobal: 600,
  activePerIp: 2, activeGlobal: 4, bytesPerIp: 384 * 1024 ** 2, bytesGlobal: 2 * 1024 ** 3,
}

function clientAddress(request, context) {
  const peer = context?.incoming?.socket?.remoteAddress
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return ''
  const address = request.headers.get('x-forwarded-for')?.trim() || peer
  if (!isIP(address)) return ''
  return address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address
}

function budget(windowMs, perIp, globalMax, now) {
  const counts = new Map()
  let resetAt = 0, total = 0
  return (ip, amount = 1) => {
    const time = now()
    if (time >= resetAt) {
      counts.clear()
      resetAt = (Math.floor(time / windowMs) + 1) * windowMs
      total = 0
    }
    const current = counts.get(ip) || 0
    if (amount === 0) return total < globalMax && current < perIp
    if (total + amount > globalMax || current + amount > perIp) return false
    if (!counts.has(ip) && counts.size >= 4096) return false
    counts.set(ip, current + amount)
    total += amount
    return true
  }
}

function selection(header, size) {
  if (header === null) return { start: 0, end: size - 1, partial: false }
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(header)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return null
  return { start, end, partial: true }
}

function reply(request, status, code, headers = {}) {
  const eventId = 'evt_' + randomBytes(12).toString('hex')
  return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error: { code, status, eventId } }), {
    status, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Event-ID': eventId },
  })
}

export function createDemoVideo({ origin, secret, file, now = Date.now, limits = defaults, speed = bytesPerSecond }) {
  const issue = budget(10 * 60_000, limits.ticketsPerIp, limits.ticketsGlobal, now)
  const requestBudget = budget(10 * 60_000, limits.requestsPerIp, limits.requestsGlobal, now)
  const traffic = budget(60 * 60_000, limits.bytesPerIp, limits.bytesGlobal, now)
  const active = new Map()
  let activeTotal = 0
  const sign = (ip, data) => createHmac('sha256', secret).update('weshirt-demo-v1\0' + ip + '\0' + data).digest('base64url')
  const seconds = () => Math.floor(now() / 1000)

  function validTicket(request, ip) {
    const value = request.headers.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1)
    const ticket = /^(\d{10,12}\.[\w-]{22})\.([\w-]{43})$/.exec(value || '')
    if (!ticket || Number(ticket[1].split('.')[0]) <= seconds()) return false
    return timingSafeEqual(Buffer.from(ticket[2]), Buffer.from(sign(ip, ticket[1])))
  }

  async function fileSize() {
    const info = file ? await stat(file).catch(() => null) : null
    return info?.isFile() && info.size > 0 ? info.size : 0
  }

  function streamFile(request, ip, range) {
    const source = createReadStream(file, { start: range.start, end: range.end, highWaterMark: chunkBytes })
    const iterator = source[Symbol.asyncIterator]()
    const abort = new AbortController()
    const deadline = setTimeout(() => stop(), 10 * 60_000)
    deadline.unref()
    let finished = false
    function stop() {
      if (finished) return
      finished = true
      clearTimeout(deadline)
      request.signal.removeEventListener('abort', stop)
      abort.abort()
      source.destroy()
      const remaining = active.get(ip) - 1
      if (remaining) active.set(ip, remaining)
      else active.delete(ip)
      activeTotal--
    }
    active.set(ip, (active.get(ip) || 0) + 1)
    activeTotal++
    request.signal.addEventListener('abort', stop, { once: true })
    if (request.signal.aborted) stop()
    return new ReadableStream({
      async pull(controller) {
        try {
          if (finished) throw new Error('demo_video_interrupted')
          const { done, value } = await iterator.next()
          if (done) { stop(); controller.close(); return }
          await delay(Math.ceil(value.length / speed * 1000), undefined, { signal: abort.signal })
          if (!traffic(ip, value.length)) throw new Error('demo_video_budget_exceeded')
          controller.enqueue(value)
        } catch (error) {
          stop()
          controller.error(error)
        }
      },
      cancel: stop,
    })
  }

  return async (request, context) => {
    const { pathname, search } = new URL(request.url)
    if (pathname !== ticketPath && !pathname.startsWith('/media/demo/')) return null
    if (search || ![ticketPath, mediaPath].includes(pathname)) return reply(request, 404, 'not_found')
    const site = request.headers.get('sec-fetch-site')
    const ip = clientAddress(request, context)
    if (!ip || site && site !== 'same-origin') return reply(request, 403, 'demo_origin_required')
    if (pathname === ticketPath) {
      if (request.method !== 'POST') return reply(request, 405, 'method_not_allowed', { Allow: 'POST' })
      const length = request.headers.get('content-length')
      if (request.headers.get('origin') !== origin) return reply(request, 403, 'demo_origin_required')
      if (request.headers.has('transfer-encoding') || length !== null && length !== '0') return reply(request, 400, 'demo_unexpected_body')
      if (!issue(ip)) return reply(request, 429, 'demo_rate_limit', { 'Retry-After': '600' })
      if (!await fileSize()) return reply(request, 503, 'demo_unavailable')
      const data = (seconds() + ticketTtl) + '.' + randomBytes(16).toString('base64url')
      return Response.json({ url: mediaPath }, { headers: {
        'Cache-Control': 'private, no-store',
        'Set-Cookie': `${cookieName}=${data}.${sign(ip, data)}; Path=/media/demo/; Max-Age=${ticketTtl}; Secure; HttpOnly; SameSite=Strict`,
      } })
    }
    if (!['GET', 'HEAD'].includes(request.method)) return reply(request, 405, 'method_not_allowed', { Allow: 'GET, HEAD' })
    if (!validTicket(request, ip)) return reply(request, 403, 'demo_ticket_required')
    if (!requestBudget(ip)) return reply(request, 429, 'demo_rate_limit', { 'Retry-After': '600' })
    const size = await fileSize()
    if (!size) return reply(request, 503, 'demo_unavailable')
    const range = selection(request.headers.get('range'), size)
    if (!range) return reply(request, 416, 'demo_invalid_range', { 'Content-Range': 'bytes */' + size })
    const length = range.end - range.start + 1
    if (request.method === 'GET' && (activeTotal >= limits.activeGlobal || (active.get(ip) || 0) >= limits.activePerIp || !traffic(ip, 0))) {
      return reply(request, 429, 'demo_busy', { 'Retry-After': '30' })
    }
    return new Response(request.method === 'HEAD' ? null : streamFile(request, ip, range), {
      status: range.partial ? 206 : 200,
      headers: {
        'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': String(length),
        ...(range.partial ? { 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } : {}),
        'Cache-Control': 'private, no-store, no-transform', 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
      },
    })
  }
}
