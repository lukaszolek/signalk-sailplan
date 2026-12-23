'use strict'

const path = require('node:path')
const { version } = require('./package.json')
const { systemClock } = require('./src/clock')
const { schema, readConfig } = require('./src/config')
const { createReadings, PATHS } = require('./src/readings')
const { createRecorder, shape } = require('./src/recorder')
const { createQueue } = require('./src/queue')
const { createTokenStore } = require('./src/token-store')
const { createClient } = require('./src/client')
const { createSync } = require('./src/sync')
const { createPairing } = require('./src/pairing')

const TICK_MS = 1000

/**
 * @param {any} app the Signal K server API
 * @param {object} [deps] for tests and the simulator; the server passes none
 * @param {import('./src/clock').Clock} [deps.clock] time of the boat's data
 * @param {import('./src/clock').Clock} [deps.netClock] network timers
 * @param {typeof fetch} [deps.fetch]
 */
module.exports = function sailplanPlugin (app, deps = {}) {
  const clock = deps.clock || systemClock
  const netClock = deps.netClock || clock
  const fetchFn = deps.fetch || ((...args) => fetch(...args))

  /** Everything that belongs to one start(); stop() throws it away. */
  let runtime = null

  const status = (text) => app.setPluginStatus(text)
  const problem = (text) => (app.setPluginError || app.setPluginStatus).call(app, text)
  const log = (text) => (app.error || console.error).call(app, text)

  function start (settings) {
    stop()
    const rt = {
      stopped: false,
      state: 'starting',
      code: null,
      queued: 0,
      lastSync: null,
      dropped: 0,
      unsubscribes: [],
      tickTimer: null,
      queue: null,
      sync: null,
      pairing: null,
      client: null
    }
    runtime = rt
    try {
      const config = readConfig(settings)
      const dir = app.getDataDirPath()
      const tokens = createTokenStore({ dir })
      rt.queue = createQueue({
        dir: path.join(dir, 'queue'),
        clock,
        onDrop (count) {
          rt.dropped += count
          log(`The offline queue is full or too old: dropped the ${count} oldest samples`)
        }
      })
      rt.queued = rt.queue.count()
      rt.client = createClient({ baseUrl: config.serverUrl, fetch: fetchFn, clock: netClock })

      const saved = tokens.load()
      const sameServer = saved && saved.server === config.serverUrl
      if (sameServer && saved.token) {
        connect(rt, config, tokens, saved.token)
      } else {
        // A different server: nothing recorded for the old one goes to it.
        if (saved && !sameServer) {
          tokens.save({ server: config.serverUrl })
          rt.queue.clear()
          rt.queued = 0
        }
        pair(rt, config, tokens)
      }
    } catch (error) {
      rt.state = 'error'
      log(error.message)
      problem(error.message)
    }
  }

  function pair (rt, config, tokens) {
    rt.state = 'pairing'
    status('Asking Sailplan for a pairing code')
    rt.pairing = createPairing({
      client: rt.client,
      clock: netClock,
      name: config.deviceName,
      pluginVersion: version,
      onCode (code) {
        rt.code = code
        status(`Enter code ${code} in Sailplan: Connect → Signal K`)
      },
      onWaiting (message) {
        status(rt.code ? `Enter code ${rt.code} in Sailplan: Connect → Signal K (${message}, retrying)` : `${message}, retrying`)
      },
      onGiveUp () {
        rt.state = 'unpaired'
        rt.code = null
        problem('Not paired. Restart the plugin to get a new code')
      },
      onPaired ({ token, deviceId }, stopped) {
        try {
          tokens.save({ token, deviceId, server: config.serverUrl })
          if (stopped) return
          rt.code = null
          connect(rt, config, tokens, token)
        } catch (error) {
          log(`Could not finish pairing: ${error.message}`)
          if (!stopped) problem(`Could not finish pairing: ${error.message}`)
        }
      }
    })
    rt.pairing.start()
  }

  function connect (rt, config, tokens, token) {
    rt.state = 'connected'
    status('Paired. Waiting for a position')
    const readings = createReadings({ clock, selfContext: app.selfContext })
    const recorder = createRecorder({ clock, readings, queue: rt.queue, ...config })

    let replaying = true
    app.subscriptionmanager.subscribe(
      {
        context: 'vessels.self',
        subscribe: PATHS.map((p) => ({ path: p, policy: 'instant' }))
      },
      rt.unsubscribes,
      (error) => log(`Signal K subscription: ${error}`),
      (delta) => readings.handleDelta(delta, { cached: replaying })
    )
    replaying = false

    let lastPrune = clock.mono()
    const tick = () => {
      if (rt.stopped) return
      try {
        recorder.tick()
        rt.queued = rt.queue.count()
        if (clock.mono() - lastPrune > 60_000) {
          lastPrune = clock.mono()
          rt.queue.flush()
          rt.queue.prune()
        }
      } catch (error) {
        log(`Could not save a sample: ${error.message}`)
        problem(`Could not save a sample: ${error.message}`)
      }
      rt.tickTimer = clock.setTimeout(tick, TICK_MS)
    }
    rt.tickTimer = clock.setTimeout(tick, TICK_MS)

    rt.sync = createSync({
      client: rt.client,
      queue: rt.queue,
      token,
      clock: netClock,
      pluginVersion: version,
      log,
      current () {
        const reading = readings.snapshot()
        return reading.ts === null ? null : shape(reading, config.sendInstruments)
      },
      onState ({ kind, queued, message }) {
        rt.queued = queued
        const lost = rt.dropped ? `. Warning: ${rt.dropped} old samples were dropped` : ''
        if (kind === 'ok') {
          rt.lastSync = clock.now()
          const waiting = queued > 0 ? `, ${queued} waiting` : ''
          const gps = readings.snapshot().lat === undefined ? ', waiting for a position' : ''
          status(`Connected to Sailplan${waiting}${gps}${lost}`)
        } else if (kind === 'offline') {
          status(`Offline, ${queued} waiting${lost}`)
        } else {
          problem(`${message}, ${queued} waiting. Retrying${lost}`)
        }
      },
      onRevoked () {
        tokens.save({ server: config.serverUrl })
        release(rt)
        // The next account to pair may be another crew: it must not get this one's track.
        rt.queue.clear()
        rt.queued = 0
        rt.state = 'revoked'
        problem('Pair again: Sailplan no longer accepts this device. Restart the plugin to get a new code')
      }
    })
    rt.sync.start()
  }

  /** Ends recording: subscriptions and the recording timer. */
  function release (rt) {
    for (const unsubscribe of rt.unsubscribes.splice(0)) unsubscribe()
    clock.clearTimeout(rt.tickTimer)
    rt.tickTimer = null
  }

  function stop () {
    const rt = runtime
    if (!rt) return
    runtime = null
    rt.stopped = true
    if (rt.pairing) rt.pairing.stop()
    if (rt.sync) rt.sync.stop()
    if (rt.client) rt.client.abortAll()
    release(rt)
    try {
      if (rt.queue) rt.queue.close()
    } catch (error) {
      log(`Could not close the queue: ${error.message}`)
    }
  }

  return {
    id: 'signalk-sailplan',
    name: 'Sailplan Connect',
    description: 'Send position and instrument readings to Sailplan (beta)',
    schema: () => schema,
    start,
    stop,
    /** Admin only. Never includes the token. */
    registerWithRouter (router) {
      router.get('/status', (req, res) => {
        const rt = runtime
        res.json(rt
          ? { state: rt.state, pairingCode: rt.code, queued: rt.queued, lastSync: rt.lastSync, dropped: rt.dropped, version }
          : { state: 'stopped', version })
      })
    }
  }
}
