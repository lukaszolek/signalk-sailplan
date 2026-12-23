'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const u = require('../src/units')
const { createReadings } = require('../src/readings')
const { fakeClock, delta, T0 } = require('./helpers')

const RAD = Math.PI / 180
const KN = 1852 / 3600
const at = (clock) => new Date(clock.now()).toISOString()

function setup (values, clock = fakeClock()) {
  const readings = createReadings({ clock, selfContext: 'vessels.urn:me' })
  if (values) readings.handleDelta(delta(values, at(clock)))
  return { clock, readings }
}

test('converts SI to knots, degrees and Celsius', () => {
  const { readings } = setup({
    'navigation.position': { latitude: 37.7, longitude: 24.06 },
    'navigation.speedOverGround': 6 * KN,
    'navigation.courseOverGroundTrue': -90 * RAD,
    'navigation.headingTrue': 450 * RAD,
    'navigation.speedThroughWater': 5 * KN,
    'environment.wind.speedApparent': 12 * KN,
    'environment.wind.angleApparent': -45 * RAD,
    'environment.wind.speedTrue': 10 * KN,
    'environment.wind.angleTrueWater': 270 * RAD,
    'environment.depth.belowKeel': 12.345,
    'environment.water.temperature': 297.65
  })
  assert.deepEqual(readings.snapshot(), {
    lat: 37.7,
    lon: 24.06,
    sog: 6,
    cog: 270,
    stw: 5,
    hdg: 90,
    aws: 12,
    awa: -45, // port stays negative
    tws: 10,
    twa: -90, // 270 degrees is 90 to port
    depth: 12.35,
    depth_ref: 'keel',
    water_temp: 24.5,
    engine: null,
    ts: T0
  })
})

test('angle and number edge cases', () => {
  assert.equal(u.bearing(2 * Math.PI), 0)
  assert.equal(u.bearing(359.97 * RAD), 0)
  assert.equal(u.relativeAngle(Math.PI), 180)
  assert.equal(u.relativeAngle(-Math.PI), -180)
  assert.equal(u.relativeAngle(190 * RAD), -170)
  assert.equal(u.speed(-1), null)
  assert.equal(u.speed(NaN), null)
  assert.equal(u.speed(1000), null)
  assert.equal(u.celsius(0), null)
  assert.equal(u.depthMetres(-2), null)
})

test('computes true wind from apparent wind and speed through water', () => {
  const wind = (aws, awa, stw) => {
    const { readings } = setup({
      'environment.wind.speedApparent': aws * KN,
      'environment.wind.angleApparent': awa * RAD,
      'navigation.speedThroughWater': stw * KN
    })
    const { tws, twa } = readings.snapshot()
    return [tws, twa]
  }
  assert.deepEqual(wind(10, 0, 5), [5, 0])
  assert.deepEqual(wind(5, 180, 5), [10, 180])
  // Beam wind on the port side moves aft and stays on port.
  const [tws, twa] = wind(10, -90, 10)
  assert.equal(tws, 14.14)
  assert.equal(twa, -135)
  assert.deepEqual(wind(10, 90, 10), [14.14, 135])
  assert.deepEqual(wind(5, 0, 5), [0, undefined])
})

test('never uses speed over ground or ground referenced wind', () => {
  const { readings } = setup({
    'navigation.speedOverGround': 5,
    'environment.wind.speedApparent': 8,
    'environment.wind.angleApparent': 1,
    'environment.wind.angleTrueGround': 1,
    'environment.wind.speedOverGround': 9
  })
  const snapshot = readings.snapshot()
  assert.equal(snapshot.tws, undefined)
  assert.equal(snapshot.twa, undefined)
  assert.equal(snapshot.stw, undefined)
})

test('magnetic heading needs variation and true heading wins', () => {
  const { clock, readings } = setup({ 'navigation.headingMagnetic': 90 * RAD })
  assert.equal(readings.snapshot().hdg, undefined)
  readings.handleDelta(delta({ 'navigation.magneticVariation': 5 * RAD }, at(clock)))
  assert.equal(readings.snapshot().hdg, 95)
  readings.handleDelta(delta({ 'navigation.headingTrue': 100 * RAD }, at(clock)))
  assert.equal(readings.snapshot().hdg, 100)
})

test('depth prefers transducer, then keel, then surface', () => {
  const { clock, readings } = setup({ 'environment.depth.belowSurface': 3 })
  assert.equal(readings.snapshot().depth_ref, 'surface')
  readings.handleDelta(delta({ 'environment.depth.belowKeel': 2 }, at(clock)))
  assert.equal(readings.snapshot().depth_ref, 'keel')
  readings.handleDelta(delta({ 'environment.depth.belowTransducer': 2.5 }, at(clock)))
  assert.deepEqual([readings.snapshot().depth, readings.snapshot().depth_ref], [2.5, 'transducer'])
})

test('engine state is true, false or unknown', () => {
  const engine = (values) => setup(values).readings.snapshot().engine
  assert.equal(engine({}), null)
  assert.equal(engine({ 'propulsion.port.state': 'stopped' }), false)
  assert.equal(engine({ 'propulsion.port.revolutions': 0 }), false)
  assert.equal(engine({ 'propulsion.port.state': 'stopped', 'propulsion.starboard.revolutions': 20 }), true)
  assert.equal(engine({ 'propulsion.main.state': 'started' }), true)
  assert.equal(engine({ 'propulsion.main.state': 'unusable' }), null)
})

test('values older than 30 seconds and null values disappear', () => {
  const { clock, readings } = setup({
    'navigation.position': { latitude: 1, longitude: 2 },
    'environment.depth.belowKeel': 5,
    'propulsion.main.state': 'started'
  })
  clock.skip(30_000)
  assert.equal(readings.snapshot().depth, 5)
  clock.skip(1)
  assert.deepEqual(readings.snapshot(), { engine: null, ts: null })
  readings.handleDelta(delta({ 'environment.depth.belowKeel': 5 }, at(clock)))
  readings.handleDelta(delta({ 'environment.depth.belowKeel': null }, at(clock)))
  assert.equal(readings.snapshot().depth, undefined)
})

test('a jump of the computer clock does not make readings stale', () => {
  const { clock, readings } = setup({ 'environment.depth.belowKeel': 5 })
  clock.jump(3600_000)
  assert.equal(readings.snapshot().depth, 5)
})

test('rejects impossible positions', () => {
  for (const position of [
    { latitude: 0, longitude: 0 },
    { latitude: 91, longitude: 0 },
    { latitude: 1, longitude: 181 },
    { latitude: NaN, longitude: 1 },
    { latitude: null, longitude: null },
    null
  ]) {
    assert.equal(setup({ 'navigation.position': position }).readings.snapshot().lat, undefined)
  }
})

test('ignores other vessels', () => {
  const { clock, readings } = setup()
  readings.handleDelta(delta({ 'environment.depth.belowKeel': 5 }, at(clock), 'vessels.urn:other'))
  assert.equal(readings.snapshot().depth, undefined)
  readings.handleDelta(delta({ 'environment.depth.belowKeel': 5 }, at(clock), 'vessels.urn:me'))
  assert.equal(readings.snapshot().depth, 5)
})

test('takes time from the delta, and holds off without any trustworthy clock', () => {
  const position = { 'navigation.position': { latitude: 1, longitude: 2 } }
  const wrong = setup(null, fakeClock(Date.parse('1970-01-01T00:10:00Z')))
  wrong.readings.handleDelta(delta(position, '1970-01-01T00:10:00Z'))
  assert.equal(wrong.readings.snapshot().ts, null)
  wrong.readings.handleDelta(delta(position, '2026-07-01T09:00:00Z'))
  assert.equal(wrong.readings.snapshot().ts, T0)

  const right = setup()
  right.readings.handleDelta(delta(position, '1980-01-01T00:00:00Z'))
  assert.equal(right.readings.snapshot().ts, T0)
})

test('old values replayed by the server on subscribe are not fresh', () => {
  const { clock, readings } = setup()
  const depth = { 'environment.depth.belowKeel': 5 }
  readings.handleDelta(delta(depth, new Date(clock.now() - 60_000).toISOString()), { cached: true })
  assert.equal(readings.snapshot().depth, undefined)
  readings.handleDelta(delta(depth, new Date(clock.now() - 20_000).toISOString()), { cached: true })
  assert.equal(readings.snapshot().depth, 5)
  clock.skip(10_001)
  assert.equal(readings.snapshot().depth, undefined)
})
