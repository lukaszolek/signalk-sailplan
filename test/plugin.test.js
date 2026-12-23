'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const createPlugin = require('..')
const { fakeClock, tmpDir, delta } = require('./helpers')

async function fakeApi (t) {
  const api = { requests: [], samples: new Map(), mode: 'ok', paired: true, active: 0 }
  const server = http.createServer((req, res) => {
    let text = ''
    req.on('data', (chunk) => { text += chunk })
    req.on('end', () => {
      const body = JSON.parse(text)
      api.requests.push({ url: req.url, body, auth: req.headers.authorization })
      const reply = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' })
        res.end(JSON.stringify(data))
      }
      if (api.mode === 'down') return req.socket.destroy()
      if (req.url === '/api/device/pairing/start') {
        return reply(201, { device_code: 'device-secret', user_code: 'ABCD-2345', expires_in: 600, interval: 5 })
      }
      if (req.url === '/api/device/pairing/exchange') {
        return api.paired ? reply(200, { status: 'paired', device_id: 1, token: 'sfd_secret' }) : reply(202, { status: 'pending' })
      }
      if (api.mode === 'revoked') return reply(401, { detail: 'device_revoked' })
      for (const sample of body.samples) api.samples.set(sample.ts, sample)
      reply(200, { accepted: body.samples.length, duplicates: 0, next_interval_s: 5 })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  api.url = `http://127.0.0.1:${server.address().port}`
  return api
}

function fakeApp (dir) {
  const app = {
    messages: [],
    listeners: new Set(),
    selfContext: 'vessels.urn:me',
    getDataDirPath: () => dir,
    setPluginStatus: (m) => app.messages.push(m),
    setPluginError: (m) => app.messages.push(`ERROR ${m}`),
    error: (m) => app.messages.push(`LOG ${m}`),
    subscriptionmanager: {
      subscribe (command, unsubscribes, onError, callback) {
        app.command = command
        app.listeners.add(callback)
        unsubscribes.push(() => app.listeners.delete(callback))
      }
    }
  }
  return app
}

async function harness (t) {
  const api = await fakeApi(t)
  const dir = tmpDir(t)
  const app = fakeApp(dir)
  const clock = fakeClock()
  let pending = 0
  let maxPending = 0
  const counted = async (url, options) => {
    maxPending = Math.max(maxPending, ++pending)
    try {
      const reply = await fetch(url, options)
      const body = await reply.json()
      return { status: reply.status, headers: reply.headers, json: async () => body }
    } finally {
      pending--
    }
  }
  const plugin = createPlugin(app, { clock, fetch: counted })
  t.after(() => plugin.stop())

  /** Runs the fake clock second by second, feeding instruments. */
  async function sail (seconds, { instruments = true } = {}) {
    for (let i = 0; i < seconds; i++) {
      if (instruments) {
        const message = delta({
          'navigation.position': { latitude: 37.7, longitude: 24 + clock.mono() / 1e8 },
          'navigation.speedOverGround': 3,
          'environment.depth.belowKeel': 8
        }, new Date(clock.now()).toISOString())
        for (const listener of app.listeners) listener(message)
      }
      await clock.advance(1000)
      // Real sockets need real turns of the event loop.
      while (pending) await new Promise((resolve) => setImmediate(resolve))
    }
  }
  const status = () => {
    let body
    plugin.registerWithRouter({ get: (route, handler) => handler({}, { json: (value) => { body = value } }) })
    return body
  }
  const start = (extra) => plugin.start({ serverUrl: api.url, deviceName: 'Test boat', ...extra })
  return { api, dir, app, clock, plugin, sail, start, status, maxPending: () => maxPending }
}

const telemetry = (api) => api.requests.filter((r) => r.url === '/api/device/telemetry')
const queued = (dir) => fs.readdirSync(path.join(dir, 'queue')).filter((f) => f.startsWith('seg-'))

test('pairs, records, survives an outage and a restart, without loss', async (t) => {
  const h = await harness(t)
  h.api.paired = false
  h.start()
  await h.sail(20)
  assert.ok(h.app.messages.includes('Enter code ABCD-2345 in Sailplan: Connect → Signal K'))
  assert.equal(h.app.listeners.size, 0, 'nothing is read before pairing')
  assert.deepEqual(queued(h.dir), [])
  assert.deepEqual(h.api.requests[0].body, { name: 'Test boat', plugin_version: '0.1.0' })

  h.api.paired = true
  await h.sail(60)
  assert.equal(h.api.samples.size, 6)
  assert.equal(telemetry(h.api).at(-1).auth, 'Bearer sfd_secret')
  assert.equal(telemetry(h.api).at(-1).body.current.depth, 8)
  assert.equal(fs.statSync(path.join(h.dir, 'token.json')).mode & 0o777, 0o600)
  const state = h.status()
  assert.equal(state.state, 'connected')
  assert.ok(!JSON.stringify([state, h.app.messages]).includes('sfd_'))

  h.api.mode = 'down'
  await h.sail(600)
  assert.ok(h.app.messages.some((m) => m.startsWith('Offline, ')))
  const offline = h.status().queued
  assert.ok(offline >= 59, `queued ${offline}`)

  h.plugin.stop()
  assert.equal(h.app.listeners.size, 0)
  assert.equal(h.clock.pending().length, 0, 'no timers left')
  h.api.mode = 'ok'
  h.start()
  await h.sail(30)
  assert.equal(h.api.requests.filter((r) => r.url.endsWith('/start')).length, 1, 'still paired')
  assert.equal(h.status().queued, 0)
  // 690 s under way at one sample per 10 s, with one extra at the restart.
  assert.ok(h.api.samples.size >= 69, `stored ${h.api.samples.size}`)
  const times = [...h.api.samples.keys()].sort((a, b) => a - b)
  const gaps = times.slice(1).map((ts, i) => ts - times[i])
  assert.ok(Math.max(...gaps) <= 11_000)
  assert.equal(h.maxPending(), 1)
})

test('sends no position that is stale, and only position when asked', async (t) => {
  const h = await harness(t)
  h.start({ sendInstruments: false })
  await h.sail(30)
  const before = h.api.samples.size
  assert.ok([...h.api.samples.values()].every((s) => s.depth === undefined && s.lat && s.sog))
  await h.sail(40, { instruments: false })
  const after = h.api.samples.size
  await h.sail(120, { instruments: false })
  assert.equal(h.api.samples.size, after)
  assert.ok(after - before <= 4)
  assert.equal(telemetry(h.api).at(-1).body.current, null)
})

test('a revoked device forgets its token and pairs again after a restart', async (t) => {
  const h = await harness(t)
  h.start()
  await h.sail(20)
  h.api.mode = 'revoked'
  await h.sail(10)
  assert.equal(h.status().state, 'revoked')
  assert.equal(h.status().queued, 0, 'the next account must not receive this track')
  assert.ok(h.app.messages.at(-1).startsWith('ERROR Pair again'))
  assert.ok(!fs.readFileSync(path.join(h.dir, 'token.json'), 'utf8').includes('sfd_'))
  assert.equal(h.app.listeners.size, 0)
  const count = h.api.requests.length
  await h.sail(60)
  assert.equal(h.api.requests.length, count)
  h.api.mode = 'ok'
  h.api.paired = false
  h.start()
  await h.sail(5)
  assert.equal(h.status().pairingCode, 'ABCD-2345')
})

test('a token and queue for another server are not reused', async (t) => {
  const h = await harness(t)
  h.start()
  await h.sail(10)
  h.plugin.stop()
  h.api.paired = false
  h.api.requests.length = 0
  h.start({ serverUrl: h.api.url.replace('127.0.0.1', 'localhost') })
  await h.sail(1)
  assert.equal(h.status().state, 'pairing')
  assert.equal(h.status().queued, 0)
  assert.ok(h.api.requests.every((r) => !r.auth))
})

test('refuses an insecure server address', async (t) => {
  const h = await harness(t)
  h.plugin.start({ serverUrl: 'http://example.org' })
  assert.match(h.app.messages.at(-1), /^ERROR .*https/)
  assert.equal(h.clock.pending().length, 0)
  h.plugin.stop()
  h.plugin.stop()
})

test('plugin shape', () => {
  const plugin = createPlugin({})
  assert.equal(plugin.id, 'signalk-sailplan')
  assert.equal(plugin.schema().properties.serverUrl.default, 'https://sailplan.net')
})
