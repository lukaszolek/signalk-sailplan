'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createClient, backoffMs } = require('../src/client')
const { createSync } = require('../src/sync')
const { createPairing } = require('../src/pairing')
const { createQueue } = require('../src/queue')
const { fakeClock, tmpDir, response, ok, T0 } = require('./helpers')

function setup (t, { count = 0, handler }) {
  const clock = fakeClock()
  const queue = createQueue({ dir: tmpDir(t), clock })
  for (let i = 1; i <= count; i++) queue.append({ ts: T0 - count + i, lat: 1, lon: 2 })
  const requests = []
  const stored = []
  const states = []
  const logs = []
  let active = 0
  let maxActive = 0
  let revoked = 0
  const fetch = async (url, options) => {
    const request = { url, body: JSON.parse(options.body), headers: options.headers, at: clock.mono(), signal: options.signal }
    requests.push(request)
    maxActive = Math.max(maxActive, ++active)
    try {
      const reply = await handler(request, requests.length)
      if (reply.status === 200) stored.push(...request.body.samples.map((s) => s.ts))
      return reply
    } finally {
      active--
    }
  }
  const client = createClient({ baseUrl: 'https://example.test', fetch, clock })
  const sync = createSync({
    client,
    queue,
    token: 'sfd_secret',
    clock,
    current: () => ({ ts: clock.now(), depth: 3 }),
    pluginVersion: '0.1.0',
    onState: (s) => states.push(s),
    onRevoked: () => revoked++,
    log: (m) => logs.push(m),
    random: () => 1
  })
  sync.start(0)
  return { clock, queue, sync, client, requests, stored, states, logs, maxActive: () => maxActive, revoked: () => revoked }
}

const unique = (list) => new Set(list).size

test('drains a backlog in batches of 500, one request at a time', async (t) => {
  const run = setup(t, { count: 1200, handler: (r) => ok(r.body.samples.length, 30) })
  await run.clock.advance(1000)
  assert.deepEqual(run.requests.map((r) => r.body.samples.length), [500, 500, 200])
  assert.deepEqual(run.requests.map((r) => r.body.queued), [700, 200, 0])
  assert.equal(run.requests[0].url, 'https://example.test/api/device/telemetry')
  assert.equal(run.requests[0].headers.Authorization, 'Bearer sfd_secret')
  assert.equal(run.requests[0].body.plugin_version, '0.1.0')
  assert.ok(run.requests[1].at - run.requests[0].at >= 300)
  assert.equal(run.queue.count(), 0)
  assert.equal(unique(run.stored), 1200)
  // Then it waits as long as the server asks, sending a heartbeat.
  await run.clock.advance(30_000)
  assert.equal(run.requests.length, 4)
  assert.deepEqual(run.requests[3].body.samples, [])
  assert.equal(run.requests[3].body.current.depth, 3)
})

test('retries after network and server errors without loss or duplicates', async (t) => {
  const run = setup(t, {
    count: 10,
    handler: (r, n) => {
      if (n === 1) throw new TypeError('fetch failed')
      if (n === 2) return response(503, null)
      return ok(r.body.samples.length)
    }
  })
  await run.clock.advance(1)
  assert.equal(run.queue.count(), 10)
  assert.equal(run.states[0].kind, 'offline')
  await run.clock.advance(2000)
  assert.equal(run.requests.length, 2)
  await run.clock.advance(4000)
  assert.equal(run.queue.count(), 0)
  assert.equal(run.stored.length, 10)
  assert.equal(unique(run.stored), 10)
})

test('keeps samples when a 200 is not from Sailplan', async (t) => {
  const run = setup(t, { count: 3, handler: () => ({ status: 200, headers: { get: () => null }, json: async () => { throw new SyntaxError('html') } }) })
  await run.clock.advance(1)
  assert.equal(run.queue.count(), 3)
})

test('waits for Retry-After on 429', async (t) => {
  const run = setup(t, { count: 1, handler: (r, n) => n === 1 ? response(429, null, { 'retry-after': '60' }) : ok(1) })
  await run.clock.advance(59_000)
  assert.equal(run.requests.length, 1)
  await run.clock.advance(1000)
  assert.equal(run.requests.length, 2)
  assert.equal(run.queue.count(), 0)
})

test('stops for good on 401', async (t) => {
  const run = setup(t, { count: 2, handler: () => response(401, { detail: 'device_revoked' }) })
  await run.clock.advance(600_000)
  assert.equal(run.requests.length, 1)
  assert.equal(run.revoked(), 1)
  assert.equal(run.queue.count(), 2)
})

test('isolates and drops only the sample rejected with 422', async (t) => {
  const bad = T0 - 1200 + 700
  const run = setup(t, {
    count: 1200,
    handler: (r) => r.body.samples.some((s) => s.ts === bad) ? response(422, null) : ok(r.body.samples.length)
  })
  await run.clock.advance(60_000)
  assert.equal(run.queue.count(), 0)
  assert.equal(run.stored.length, 1199)
  assert.equal(unique(run.stored), 1199)
  assert.ok(!run.stored.includes(bad))
  assert.equal(run.logs.length, 1)
})

test('a rejected current reading does not cost a sample', async (t) => {
  const run = setup(t, { count: 1, handler: (r) => r.body.current ? response(422, null) : ok(r.body.samples.length) })
  await run.clock.advance(1000)
  assert.deepEqual(run.stored, [T0])
  assert.equal(run.logs.length, 0)
})

test('drops nothing when every request is a 422', async (t) => {
  const run = setup(t, { count: 4, handler: () => response(422, null) })
  await run.clock.advance(3600_000)
  assert.equal(run.queue.count(), 4)
})

test('never has two requests in flight, and times out a hung one', async (t) => {
  const run = setup(t, {
    count: 2,
    handler: (r, n) => n === 1
      ? new Promise((resolve, reject) => r.signal.addEventListener('abort', () => reject(new Error('aborted'))))
      : ok(r.body.samples.length)
  })
  await run.clock.advance(19_000)
  run.sync.start(0)
  await run.clock.advance(100)
  assert.equal(run.requests.length, 1)
  await run.clock.advance(10_000)
  assert.equal(run.maxActive(), 1)
  assert.equal(run.queue.count(), 0)
})

test('backoff grows, is capped and has jitter', () => {
  assert.equal(backoffMs(1, () => 1), 2000)
  assert.equal(backoffMs(3, () => 1), 8000)
  assert.equal(backoffMs(100, () => 1), 300_000)
  assert.equal(backoffMs(3, () => 0), 4000)
})

function pairing (t, handler) {
  const clock = fakeClock()
  const events = { codes: [], paired: [], gaveUp: 0, routes: [] }
  const client = createClient({
    baseUrl: 'https://example.test',
    clock,
    fetch: async (url, options) => {
      const route = url.split('/').at(-1)
      events.routes.push(route)
      return handler(route, JSON.parse(options.body), events)
    }
  })
  const flow = createPairing({
    client,
    clock,
    name: 'Boat',
    pluginVersion: '0.1.0',
    onCode: (code) => events.codes.push(code),
    onPaired: (data) => events.paired.push(data),
    onWaiting: () => {},
    onGiveUp: () => events.gaveUp++,
    random: () => 1
  })
  flow.start()
  return { clock, events, flow }
}

const started = (n) => response(201, { device_code: `d${n}`, user_code: `ABCD-234${n}`, expires_in: 600, interval: 5 })

test('pairing shows a code and polls until it is paired', async (t) => {
  let polls = 0
  const { clock, events } = pairing(t, (route) => {
    if (route === 'start') return started(1)
    return ++polls < 3 ? response(202, { status: 'pending' }) : response(200, { token: 'sfd_x', device_id: 7 })
  })
  await clock.advance(60_000)
  assert.deepEqual(events.codes, ['ABCD-2341'])
  assert.deepEqual(events.paired, [{ token: 'sfd_x', deviceId: 7 }])
  assert.equal(events.routes.length, 4)
})

test('pairing renews an expired code and gives up after an hour', async (t) => {
  let n = 0
  const { clock, events } = pairing(t, (route) => route === 'start' ? started(++n % 10) : response(202, {}))
  await clock.advance(3 * 3600_000)
  assert.equal(events.codes.length, 6)
  assert.equal(events.gaveUp, 1)
  assert.equal(clock.pending().length, 0)
})

test('pairing asks for a new code on 410 and survives errors', async (t) => {
  let n = 0
  const { clock, events, flow } = pairing(t, (route) => {
    if (route === 'exchange') return response(410, { detail: 'pairing_expired' })
    if (++n === 1) throw new TypeError('fetch failed')
    return started(n)
  })
  await clock.advance(30_000)
  assert.ok(events.codes.length >= 2)
  flow.stop()
  assert.equal(clock.pending().length, 0)
})
