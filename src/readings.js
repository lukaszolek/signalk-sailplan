'use strict'

const { isPlausibleTime } = require('./clock')
const u = require('./units')

const STALE_MS = 30_000

/** Paths the plugin subscribes to. `propulsion.*` covers every engine. */
const PATHS = [
  'navigation.position',
  'navigation.speedOverGround',
  'navigation.courseOverGroundTrue',
  'navigation.headingTrue',
  'navigation.headingMagnetic',
  'navigation.magneticVariation',
  'navigation.speedThroughWater',
  'environment.wind.speedTrue',
  'environment.wind.angleTrueWater',
  'environment.wind.speedApparent',
  'environment.wind.angleApparent',
  'environment.depth.belowTransducer',
  'environment.depth.belowKeel',
  'environment.depth.belowSurface',
  'environment.water.temperature',
  'propulsion.*'
]

const WANTED = new Set(PATHS)
const ENGINE_PATH = /^propulsion\.[^.]+\.(state|revolutions)$/

const DEPTHS = [
  ['environment.depth.belowTransducer', 'transducer'],
  ['environment.depth.belowKeel', 'keel'],
  ['environment.depth.belowSurface', 'surface']
]

function validPosition (value) {
  if (!value || typeof value !== 'object') return null
  const { latitude: lat, longitude: lon } = value
  if (!u.isNum(lat) || !u.isNum(lon)) return null
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null
  // "Null island": what a GPS without a fix often reports.
  if (Math.abs(lat) < 0.001 && Math.abs(lon) < 0.001) return null
  return { lat: u.round(lat, 6), lon: u.round(lon, 6) }
}

/**
 * Keeps the latest value of every path of this vessel and turns them into a
 * reading in contract units.
 *
 * @param {object} options
 * @param {import('./clock').Clock} options.clock
 * @param {string} [options.selfContext] e.g. "vessels.urn:mrn:..."
 */
function createReadings ({ clock, selfContext }) {
  /** @type {Map<string, {value: unknown, mono: number, ts: number|null}>} */
  const latest = new Map()

  /**
   * When a value was measured, in wall time. The delta (GPS) timestamp wins
   * when it is sane, because a Raspberry Pi without a battery clock is often
   * wrong. Null when neither clock can be trusted.
   */
  function timeOf (timestamp, receivedAt) {
    const source = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
    if (isPlausibleTime(source)) return Math.round(source)
    return isPlausibleTime(receivedAt) ? Math.round(receivedAt) : null
  }

  /**
   * @param {any} delta
   * @param {{cached?: boolean}} [options] `cached` marks values the server
   *   replays when we subscribe: their age comes from their own timestamp.
   */
  function handleDelta (delta, { cached = false } = {}) {
    const context = delta && delta.context
    if (context && context !== 'vessels.self' && selfContext && context !== selfContext) return
    for (const update of (delta && delta.updates) || []) {
      for (const { path, value } of update.values || []) {
        if (!WANTED.has(path) && !ENGINE_PATH.test(path)) continue
        const now = clock.now()
        let age = 0
        if (cached) {
          const source = Date.parse(update.timestamp)
          if (!Number.isFinite(source)) continue
          age = now - source
          if (age > STALE_MS || age < -STALE_MS) continue
        }
        latest.set(path, {
          value,
          mono: clock.mono() - Math.max(0, age),
          ts: timeOf(update.timestamp, now)
        })
      }
    }
  }

  function fresh (path) {
    const entry = latest.get(path)
    if (!entry || entry.value === null || entry.value === undefined) return null
    return clock.mono() - entry.mono > STALE_MS ? null : entry
  }

  function number (path) {
    const entry = fresh(path)
    return entry && u.isNum(entry.value) ? entry.value : null
  }

  function engineRunning () {
    let known = false
    for (const path of latest.keys()) {
      const match = ENGINE_PATH.exec(path)
      if (!match) continue
      const entry = fresh(path)
      if (!entry) continue
      if (match[1] === 'revolutions') {
        if (!u.isNum(entry.value) || entry.value < 0) continue
        if (entry.value > 0) return true
        known = true
      } else if (entry.value === 'started') {
        return true
      } else if (entry.value === 'stopped') {
        known = true
      }
    }
    return known ? false : null
  }

  /**
   * Fresh values in contract units. Missing and stale ones are left out,
   * except `engine`, which is null when unknown. `ts` is the time of the
   * position, or of the newest value when there is no position, or null.
   */
  function snapshot () {
    const reading = {}
    let newest = null
    const used = (...paths) => {
      for (const path of paths) {
        const ts = latest.get(path).ts
        if (ts !== null && (newest === null || ts > newest)) newest = ts
      }
    }
    const put = (key, value, ...paths) => {
      if (value === null) return
      reading[key] = value
      used(...paths)
    }
    const simple = (key, path, convert) => {
      const value = number(path)
      if (value !== null) put(key, convert(value), path)
    }

    const positionEntry = fresh('navigation.position')
    const position = positionEntry && validPosition(positionEntry.value)
    if (position) Object.assign(reading, position)

    simple('sog', 'navigation.speedOverGround', u.speed)
    simple('cog', 'navigation.courseOverGroundTrue', u.bearing)
    simple('stw', 'navigation.speedThroughWater', u.speed)

    const headingTrue = number('navigation.headingTrue')
    const headingMagnetic = number('navigation.headingMagnetic')
    const variation = number('navigation.magneticVariation')
    if (headingTrue !== null) {
      put('hdg', u.bearing(headingTrue), 'navigation.headingTrue')
    } else if (headingMagnetic !== null && variation !== null) {
      put('hdg', u.bearing(headingMagnetic + variation), 'navigation.headingMagnetic')
    }

    simple('aws', 'environment.wind.speedApparent', (v) => u.speed(v, 200))
    simple('awa', 'environment.wind.angleApparent', u.relativeAngle)

    // Water referenced wind only. angleTrueGround and speedOverGround are
    // ground referenced and are deliberately never read.
    let tws = number('environment.wind.speedTrue')
    let twa = number('environment.wind.angleTrueWater')
    let twsFrom = ['environment.wind.speedTrue']
    let twaFrom = ['environment.wind.angleTrueWater']
    if (tws === null || twa === null) {
      const inputs = [
        'environment.wind.speedApparent',
        'environment.wind.angleApparent',
        'navigation.speedThroughWater'
      ]
      const [aws, awa, stw] = inputs.map(number)
      if (aws !== null && awa !== null && stw !== null && aws >= 0 && stw >= 0) {
        const computed = u.trueWind(aws, awa, stw)
        tws = computed.speed
        twa = computed.angle
        twsFrom = inputs
        twaFrom = inputs
      }
    }
    if (tws !== null) put('tws', u.speed(tws, 200), ...twsFrom)
    if (twa !== null) put('twa', u.relativeAngle(twa), ...twaFrom)

    for (const [path, ref] of DEPTHS) {
      const value = number(path)
      const depth = value === null ? null : u.depthMetres(value)
      if (depth === null) continue
      put('depth', depth, path)
      reading.depth_ref = ref
      break
    }

    simple('water_temp', 'environment.water.temperature', u.celsius)
    reading.engine = engineRunning()

    reading.ts = position ? positionEntry.ts : newest
    return reading
  }

  return { handleDelta, snapshot }
}

module.exports = { createReadings, PATHS, STALE_MS }
