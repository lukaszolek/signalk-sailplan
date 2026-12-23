'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const T0 = Date.parse('2026-07-01T09:00:00.000Z')

function tmpDir (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-sailplan-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Lets promises and local network callbacks run. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** A clock that only moves when the test says so. */
function fakeClock (start = T0) {
  let now = start
  let mono = 0
  let seq = 0
  const timers = new Map()
  const clock = {
    now: () => now,
    mono: () => mono,
    setTimeout (fn, ms) {
      timers.set(++seq, { at: mono + Math.max(0, ms), fn })
      return seq
    },
    clearTimeout: (id) => timers.delete(id),
    pending: () => [...timers.values()].map((t) => t.at - mono),
    /** Moves time without firing timers. */
    skip (ms) {
      now += ms
      mono += ms
    },
    jump (ms) { now += ms },
    /** Moves time, firing timers in order and letting promises run. */
    async advance (ms) {
      const end = mono + ms
      for (;;) {
        await settle()
        let next = null
        for (const [id, timer] of timers) {
          if (timer.at <= end && (!next || timer.at < next[1].at)) next = [id, timer]
        }
        if (!next) break
        timers.delete(next[0])
        clock.skip(Math.max(0, next[1].at - mono))
        next[1].fn()
      }
      clock.skip(end - mono)
      await settle()
    }
  }
  return clock
}

const delta = (values, timestamp, context = 'vessels.self') => ({
  context,
  updates: [{ timestamp, values: Object.entries(values).map(([p, value]) => ({ path: p, value })) }]
})

const response = (status, body, headers = {}) => ({
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body
})

const ok = (samples, next = 5) => response(200, { accepted: samples, duplicates: 0, next_interval_s: next })

module.exports = { T0, tmpDir, settle, fakeClock, delta, response, ok }
