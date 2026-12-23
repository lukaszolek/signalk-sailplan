'use strict'

const { backoffMs } = require('./client')

const GIVE_UP_MS = 60 * 60_000

/**
 * The device pairing flow: ask for a code, show it, and wait until the owner
 * enters it in Sailplan. Stops after an hour.
 */
function createPairing ({ client, clock, name, pluginVersion, onCode, onPaired, onWaiting, onGiveUp, random }) {
  let timer = null
  let stopped = false
  let failures = 0
  /** @type {{deviceCode: string, intervalMs: number, expires: number}|null} */
  let code = null
  const deadline = clock.mono() + GIVE_UP_MS

  function schedule (ms) {
    if (stopped) return
    timer = clock.setTimeout(run, ms)
  }

  function retry (response, message) {
    failures += 1
    onWaiting(message)
    return response && response.retryAfterMs !== null
      ? Math.max(response.retryAfterMs, 1000)
      : backoffMs(failures, random)
  }

  /** @returns {Promise<number|null>} delay until the next step, null when done */
  async function step () {
    if (clock.mono() >= deadline) {
      onGiveUp()
      return null
    }
    if (code && clock.mono() >= code.expires) code = null

    if (!code) {
      const response = await client.post('/device/pairing/start', { name, plugin_version: pluginVersion })
      if (stopped) return null
      const body = response.body
      if (response.status !== 201 || !body || !body.device_code || !body.user_code) {
        return retry(response, `Sailplan answered ${response.status}`)
      }
      failures = 0
      code = {
        deviceCode: body.device_code,
        intervalMs: Math.max(Number(body.interval) || 5, 1) * 1000,
        expires: clock.mono() + (Number(body.expires_in) || 600) * 1000
      }
      onCode(body.user_code)
      return code.intervalMs
    }

    const response = await client.post('/device/pairing/exchange', { device_code: code.deviceCode })
    // The token is handed out only once: keep it even if we are stopping.
    if (response.status === 200 && response.body && response.body.token) {
      onPaired({ token: response.body.token, deviceId: response.body.device_id }, stopped)
      return null
    }
    if (stopped) return null
    if (response.status === 202) {
      failures = 0
      return code.intervalMs
    }
    if (response.status === 410) {
      code = null
      return 1000
    }
    return retry(response, `Sailplan answered ${response.status}`)
  }

  async function run () {
    if (stopped) return
    let delay
    try {
      delay = await step()
    } catch (error) {
      delay = stopped ? null : retry(null, 'No connection to Sailplan')
    }
    if (delay !== null) schedule(delay)
  }

  return {
    start: () => schedule(0),
    stop () {
      stopped = true
      clock.clearTimeout(timer)
    }
  }
}

module.exports = { createPairing, GIVE_UP_MS }
