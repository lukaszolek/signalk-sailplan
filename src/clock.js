'use strict'

const { performance } = require('node:perf_hooks')

/**
 * Time and timers, injected so that tests and the simulator can control them.
 * `now` is wall time (may jump when a Raspberry Pi syncs its clock), `mono`
 * never jumps and is what ages and intervals are measured with.
 *
 * @typedef {object} Clock
 * @property {() => number} now
 * @property {() => number} mono
 * @property {(fn: () => void, ms: number) => unknown} setTimeout
 * @property {(handle: any) => void} clearTimeout
 */

/** @type {Clock} */
const systemClock = {
  now: () => Date.now(),
  mono: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle)
}

/** A wall clock before 2025 means the computer has not set its time yet. */
function isPlausibleTime (ms) {
  if (!Number.isFinite(ms)) return false
  const year = new Date(ms).getUTCFullYear()
  return year >= 2025 && year < 2100
}

module.exports = { systemClock, isPlausibleTime }
