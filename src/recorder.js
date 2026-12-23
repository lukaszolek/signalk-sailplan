'use strict'

const MOVING_KN = 0.5
const BOGUS_FUTURE_MS = 10 * 60_000

/** Only position, speed and course: what is sent when instruments are off. */
const POSITION_FIELDS = ['ts', 'lat', 'lon', 'sog', 'cog']

/** Drops unknown values and, if wanted, everything that is not navigation. */
function shape (reading, sendInstruments) {
  const out = {}
  for (const [key, value] of Object.entries(reading)) {
    if (value === null || value === undefined) continue
    if (!sendInstruments && !POSITION_FIELDS.includes(key)) continue
    out[key] = value
  }
  return out
}

/**
 * Decides when a reading becomes a sample: every `movingMs` under way, every
 * `stationaryMs` otherwise, and at once when the boat starts to move.
 *
 * @param {object} options
 * @param {import('./clock').Clock} options.clock
 * @param {{snapshot: () => any}} options.readings
 * @param {{append: (sample: object) => void}} options.queue
 */
function createRecorder ({ clock, readings, queue, movingMs, stationaryMs, sendInstruments }) {
  let lastMono = null
  let lastTs = 0
  let wasMoving = false

  /** @returns {object|null} the recorded sample */
  function tick () {
    const reading = readings.snapshot()
    // No fresh position, or no trustworthy time: nothing to record.
    if (reading.lat === undefined || reading.ts === null) return null

    const moving = typeof reading.sog === 'number' && reading.sog > MOVING_KN
    const startedMoving = moving && !wasMoving
    const interval = moving ? movingMs : stationaryMs
    // The half second of slack absorbs timer jitter.
    const due = lastMono === null || startedMoving || clock.mono() - lastMono >= interval - 500
    if (!due) return null

    // Timestamps only go forward. The exception: the earlier ones were from a
    // wrong clock that was far ahead and has since been corrected.
    if (reading.ts <= lastTs && lastTs - reading.ts < BOGUS_FUTURE_MS) return null

    const sample = shape(reading, sendInstruments)
    queue.append(sample)
    lastTs = reading.ts
    lastMono = clock.mono()
    wasMoving = moving
    return sample
  }

  return { tick }
}

module.exports = { createRecorder, shape, MOVING_KN }
