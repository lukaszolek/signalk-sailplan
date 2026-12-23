#!/usr/bin/env node
'use strict'

/**
 * Sails Lavrio → Vourkari (Kea) through the real plugin code with a fake
 * Signal K server. Invented data for testing: not for navigation.
 *
 *   node dev/simulate.js --server http://localhost:8000 [--speed 60]
 *     [--offline-at 20 --offline-for 30] [--data-dir DIR]
 *
 * Press Enter to lose or restore the connection by hand.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')
const { parseArgs } = require('node:util')
const createPlugin = require('..')
const { systemClock } = require('../src/clock')

const ROUTE = [
  [37.7125, 24.0620], // Lavrio harbour
  [37.7130, 24.0800],
  [37.7520, 24.1050], // round the north end of Makronisos
  [37.7570, 24.1400],
  [37.7200, 24.2000],
  [37.6850, 24.2900],
  [37.6750, 24.3110], // entrance to Agios Nikolaos bay
  [37.6680, 24.3250],
  [37.6665, 24.3305] // Vourkari
]
const RAD = Math.PI / 180
const MS_PER_KN = 1852 / 3600

const legs = ROUTE.slice(1).map((to, i) => {
  const from = ROUTE[i]
  const north = (to[0] - from[0]) * 60
  const east = (to[1] - from[1]) * 60 * Math.cos(from[0] * RAD)
  return { from, to, miles: Math.hypot(north, east), course: (Math.atan2(east, north) / RAD + 360) % 360 }
})
const totalMiles = legs.reduce((sum, leg) => sum + leg.miles, 0)

/** The boat after `miles` along the route, `t` seconds after casting off. */
function boatAt (miles, t) {
  let rest = Math.min(miles, totalMiles)
  let leg = legs[0]
  for (leg of legs) {
    if (rest <= leg.miles) break
    rest -= leg.miles
  }
  const f = leg.miles ? Math.min(rest / leg.miles, 1) : 1
  const arrived = miles >= totalMiles
  // Motor out of one harbour and into the other, sail in between.
  const engine = !arrived && (miles < 1 || totalMiles - miles < 1)
  // A summer meltemi from just east of north.
  const windFrom = 10 + 8 * Math.sin(t / 700)
  const tws = 15 + 3 * Math.sin(t / 420) + Math.sin(t / 45)
  const twa = ((windFrom - leg.course + 540) % 360) - 180
  const sog = arrived ? 0 : engine ? 5 : 6 + 0.6 * Math.sin(t / 130)
  const stw = arrived ? 0 : sog - 0.2
  const x = tws * Math.cos(twa * RAD) + stw
  const y = tws * Math.sin(twa * RAD)
  return {
    latitude: leg.from[0] + (leg.to[0] - leg.from[0]) * f,
    longitude: leg.from[1] + (leg.to[1] - leg.from[1]) * f,
    course: leg.course,
    sog,
    stw,
    engine,
    aws: Math.hypot(x, y),
    awa: Math.atan2(y, x),
    depth: Math.max(3, Math.min(miles, totalMiles - miles) * 40 + 4 + Math.sin(t / 60)),
    arrived
  }
}

function delta (boat, timestamp) {
  const values = [
    ['navigation.position', { latitude: boat.latitude, longitude: boat.longitude }],
    ['navigation.speedOverGround', boat.sog * MS_PER_KN],
    ['navigation.courseOverGroundTrue', boat.course * RAD],
    ['navigation.headingTrue', boat.course * RAD],
    ['navigation.speedThroughWater', boat.stw * MS_PER_KN],
    ['environment.wind.speedApparent', boat.aws * MS_PER_KN],
    ['environment.wind.angleApparent', boat.awa],
    ['environment.depth.belowTransducer', boat.depth],
    ['environment.water.temperature', 273.15 + 24.5],
    ['propulsion.main.state', boat.engine ? 'started' : 'stopped']
  ].map(([p, value]) => ({ path: p, value }))
  return { context: 'vessels.self', updates: [{ $source: 'simulator', timestamp, values }] }
}

function main () {
  const { values: args } = parseArgs({
    options: {
      server: { type: 'string' },
      speed: { type: 'string', default: '1' },
      'offline-at': { type: 'string' },
      'offline-for': { type: 'string', default: '20' },
      'data-dir': { type: 'string' },
      help: { type: 'boolean' }
    }
  })
  const speed = Number(args.speed)
  if (args.help || !args.server || !(speed >= 1 && speed <= 200)) {
    console.log('Usage: node dev/simulate.js --server URL [--speed 1..200] [--offline-at MIN --offline-for MIN] [--data-dir DIR]')
    process.exit(args.help ? 0 : 1)
  }

  // Somewhat more than the passage takes, mooring included.
  const durationMs = (totalMiles / 5.8 + 0.25) * 3600_000
  const realStart = Date.now()
  const elapsed = () => (Date.now() - realStart) * speed
  // Cast off in the past, so accelerated timestamps do not run into the future.
  const startInPast = () => Date.now() - durationMs * (1 - 1 / speed)
  let simStart = startInPast()
  const clock = {
    now: () => Math.round(simStart + elapsed()),
    mono: elapsed,
    setTimeout: (fn, ms) => setTimeout(fn, ms / speed),
    clearTimeout: (handle) => clearTimeout(handle)
  }

  let handOffline = false
  const offlineAt = args['offline-at'] === undefined ? null : Number(args['offline-at']) * 60_000
  const offlineFor = Number(args['offline-for']) * 60_000
  /** When the passage began, on the simulator's monotonic clock. */
  let castOff = null
  const isOffline = () => {
    const passage = castOff === null ? -1 : elapsed() - castOff
    return handOffline || (offlineAt !== null && passage >= offlineAt && passage < offlineAt + offlineFor)
  }

  const dataDir = args['data-dir'] || fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-sailplan-sim-'))
  const listeners = new Set()
  let lastLine = ''
  const say = (text) => {
    if (text !== lastLine) console.log(`[${new Date(clock.now()).toISOString().slice(11, 19)}Z] ${text}`)
    lastLine = text
  }
  const app = {
    selfContext: 'vessels.urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000000',
    getDataDirPath: () => dataDir,
    setPluginStatus: say,
    setPluginError: (text) => say(`ERROR ${text}`),
    error: (text) => console.error(text),
    debug: () => {},
    subscriptionmanager: {
      subscribe (command, unsubscribes, onError, callback) {
        listeners.add(callback)
        unsubscribes.push(() => listeners.delete(callback))
      }
    }
  }
  const plugin = createPlugin(app, {
    clock,
    netClock: systemClock,
    fetch: (url, options) => isOffline()
      ? Promise.reject(new Error('simulated loss of connection'))
      : fetch(url, options)
  })

  console.log(`Lavrio → Vourkari, ${totalMiles.toFixed(1)} nm at ${speed}x. Data in ${dataDir}`)
  plugin.start({ serverUrl: args.server, deviceName: 'Simulator' })

  // The passage starts once the plugin is paired and listening.
  let miles = 0
  let last = null
  let arrivedAt = null
  const timer = setInterval(() => {
    if (listeners.size === 0) return
    const now = elapsed()
    if (castOff === null) {
      castOff = last = now
      // Pairing took a while: set the passage time from this moment.
      simStart = startInPast() - now
    }
    const t = (now - castOff) / 1000
    const boat = boatAt(miles, t)
    miles += boat.sog * ((now - last) / 3600_000)
    last = now
    // A few minutes after mooring the instruments are switched off, so that
    // accelerated timestamps do not run into the future.
    if (boat.arrived) arrivedAt ??= now
    if (arrivedAt !== null && now - arrivedAt > 3 * 60_000) return finish()
    const message = delta(boat, new Date(clock.now()).toISOString())
    for (const listener of listeners) listener(message)
  }, Math.max(1000 / speed, 20))

  /** Waits until everything is sent, then exits. */
  function finish () {
    clearInterval(timer)
    console.log('Arrived in Vourkari. Sending what is left (Ctrl+C to quit)')
    setInterval(() => {
      let state
      plugin.registerWithRouter({ get: (route, handler) => handler({}, { json: (body) => { state = body } }) })
      if (state.queued > 0 || isOffline()) return
      plugin.stop()
      process.exit(0)
    }, 1000)
  }

  let wasOffline = false
  setInterval(() => {
    if (isOffline() !== wasOffline) {
      wasOffline = !wasOffline
      console.log(wasOffline ? '--- connection lost ---' : '--- connection restored ---')
    }
  }, 100)

  if (process.stdin.isTTY) {
    readline.createInterface({ input: process.stdin }).on('line', () => { handOffline = !handOffline })
  }
  process.on('SIGINT', () => {
    clearInterval(timer)
    plugin.stop()
    process.exit(0)
  })
}

if (require.main === module) main()

module.exports = { boatAt, delta, totalMiles }
