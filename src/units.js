'use strict'

/**
 * Signal K values are SI (m/s, radians, kelvin). These turn them into the
 * units of the API contract, returning null for anything unusable.
 */

const KNOTS_PER_MS = 3600 / 1852
const DEG_PER_RAD = 180 / Math.PI

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

function round (v, decimals) {
  const f = 10 ** decimals
  // "+ 0" turns -0 into 0.
  return Math.round(v * f) / f + 0
}

function inRange (v, min, max) {
  return isNum(v) && v >= min && v <= max ? v : null
}

/** Speed in knots, 0..max. */
function speed (ms, max = 100) {
  if (!isNum(ms) || ms < 0) return null
  return inRange(round(ms * KNOTS_PER_MS, 2), 0, max)
}

/** A compass direction in degrees, 0 <= x < 360. */
function bearing (rad) {
  if (!isNum(rad)) return null
  const deg = ((round(rad * DEG_PER_RAD, 1) % 360) + 360) % 360
  return round(deg, 1) % 360
}

/** An angle off the bow in degrees, -180..180, negative = port. */
function relativeAngle (rad) {
  if (!isNum(rad)) return null
  let deg = round(rad * DEG_PER_RAD, 1) % 360
  if (deg > 180) deg -= 360
  if (deg < -180) deg += 360
  return round(deg, 1)
}

function depthMetres (m) {
  return isNum(m) ? inRange(round(m, 2), 0, 12000) : null
}

function celsius (kelvin) {
  return isNum(kelvin) ? inRange(round(kelvin - 273.15, 1), -5, 60) : null
}

/**
 * True (water referenced) wind from apparent wind and speed through water.
 * Leeway and heel are ignored.
 *
 * @param {number} awsMs apparent wind speed, m/s
 * @param {number} awaRad apparent wind angle, radians, negative = port
 * @param {number} stwMs speed through water, m/s
 * @returns {{speed: number, angle: number|null}} m/s and radians
 */
function trueWind (awsMs, awaRad, stwMs) {
  const x = awsMs * Math.cos(awaRad) - stwMs
  const y = awsMs * Math.sin(awaRad)
  const tws = Math.hypot(x, y)
  // With almost no wind the direction is only noise.
  return { speed: tws, angle: tws < 0.05 ? null : Math.atan2(y, x) }
}

module.exports = { isNum, round, speed, bearing, relativeAngle, depthMetres, celsius, trueWind }
