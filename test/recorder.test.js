'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createRecorder } = require('../src/recorder')
const { fakeClock, T0 } = require('./helpers')

function setup (sendInstruments = true) {
  const clock = fakeClock()
  const state = { sog: 0, lat: 1, fixed: null }
  const samples = []
  const recorder = createRecorder({
    clock,
    readings: {
      snapshot: () => ({ ts: state.fixed ?? clock.now(), lat: state.lat, lon: 2, sog: state.sog, depth: 4, engine: null })
    },
    queue: { append: (sample) => samples.push(sample) },
    movingMs: 10_000,
    stationaryMs: 60_000,
    sendInstruments
  })
  const run = (seconds) => {
    for (let i = 0; i < seconds; i++) {
      recorder.tick()
      clock.skip(1000)
    }
  }
  return { clock, state, samples, run, recorder }
}

const times = (samples) => samples.map((s) => (s.ts - T0) / 1000)

test('every 60 s when stopped, at once when starting to move, then every 10 s', () => {
  const { state, samples, run } = setup()
  run(90)
  assert.deepEqual(times(samples), [0, 60])
  state.sog = 0.5
  run(5)
  assert.equal(samples.length, 2, '0.5 kn is not moving')
  state.sog = 4
  run(25)
  assert.deepEqual(times(samples), [0, 60, 95, 105, 115])
})

test('no sample without a position or with an unchanged one', () => {
  const { state, samples, run } = setup()
  state.lat = undefined
  run(5)
  assert.equal(samples.length, 0)
  state.lat = 1
  state.fixed = T0
  run(200)
  assert.equal(samples.length, 1)
})

test('recovers after a clock that was far ahead', () => {
  const { state, samples, run } = setup()
  state.fixed = T0 + 3600_000
  run(1)
  state.fixed = null
  run(61)
  assert.equal(samples.length, 2)
})

test('can send position only', () => {
  const { samples, run } = setup(false)
  run(1)
  assert.deepEqual(samples[0], { ts: T0, lat: 1, lon: 2, sog: 0 })
})
