'use strict'

const { backoffMs } = require('./client')

const BATCH = 500
/** Between backlog requests: stays under the server's 300 requests a minute. */
const DRAIN_DELAY_MS = 300

/**
 * Sends queued samples and the current reading. There is one timer and one
 * request at a time: the next run is scheduled only when the last one is done.
 *
 * @param {object} options
 * @param {() => object|null} options.current
 * @param {(state: {kind: 'ok'|'offline'|'error', queued: number, message?: string}) => void} options.onState
 * @param {() => void} options.onRevoked
 */
function createSync ({ client, queue, token, clock, current, pluginVersion, onState, onRevoked, log, random }) {
  let timer = null
  let stopped = false
  let running = false
  let failures = 0
  let intervalMs = 30_000
  /** Smaller than BATCH while looking for a sample the server rejects. */
  let limit = BATCH
  /** Set after a rejected request: the retry leaves the current reading out. */
  let bare = false

  function schedule (ms) {
    if (stopped) return
    clock.clearTimeout(timer)
    timer = clock.setTimeout(run, ms)
  }

  const send = (samples, reading, queued) => client.post('/device/telemetry', {
    samples,
    current: reading,
    queued,
    plugin_version: pluginVersion
  }, token)

  function succeeded (body) {
    failures = 0
    const next = Number(body.next_interval_s)
    if (next > 0) intervalMs = Math.min(Math.max(next, 1), 300) * 1000
  }

  function isStored (response) {
    return response.status === 200 && response.body && typeof response.body.accepted === 'number'
  }

  function failed (response, error) {
    failures += 1
    let wait = backoffMs(failures, random)
    if (response && response.retryAfterMs !== null) wait = Math.max(response.retryAfterMs, 1000)
    onState({
      kind: response ? 'error' : 'offline',
      queued: queue.count(),
      message: response ? `Sailplan answered ${response.status}` : String((error && error.message) || error)
    })
    return wait
  }

  /** @returns {Promise<number|null>} delay until the next run, null to stop */
  async function step () {
    queue.prune()
    const batch = queue.peek(limit)
    const samples = batch.items.map((item) => item.record)
    const reading = bare ? null : current()
    const response = await send(samples, reading, Math.max(0, queue.count() - samples.length))
    if (stopped) return null

    if (isStored(response)) {
      queue.ack(batch.position)
      succeeded(response.body)
      const isolating = limit < BATCH
      limit = Math.min(BATCH, limit * 2)
      bare = false
      if (response.body.rejected > 0) log(`Sailplan ignored ${response.body.rejected} samples that are too old or dated in the future`)
      const queued = queue.count()
      onState({ kind: 'ok', queued })
      // More than what one sample interval adds means there is a backlog.
      return queued > 0 && (isolating || samples.length >= BATCH) ? DRAIN_DELAY_MS : intervalMs
    }

    if (response.status === 401) {
      stopped = true
      onRevoked()
      return null
    }

    if (response.status === 422 || response.status === 413) {
      if (samples.length > 1) {
        // Halve the batch until the sample at fault is alone.
        limit = Math.ceil(samples.length / 2)
        bare = true
        return DRAIN_DELAY_MS
      }
      if (response.status === 422 && samples.length === 1) {
        if (reading !== null) {
          // The current reading may be at fault: try the sample without it.
          limit = 1
          bare = true
          return DRAIN_DELAY_MS
        }
        // Drop the sample only if the same request without it is accepted.
        const probe = await send([], null, queue.count())
        if (stopped) return null
        if (isStored(probe)) {
          log(`Dropping a sample Sailplan rejects as invalid (ts ${samples[0].ts})`)
          queue.ack(batch.position)
          limit = BATCH
          bare = false
          return DRAIN_DELAY_MS
        }
      }
      limit = BATCH
      bare = false
    }

    return failed(response)
  }

  async function run () {
    if (stopped || running) return
    running = true
    let delay
    try {
      delay = await step()
    } catch (error) {
      delay = stopped ? null : failed(null, error)
    } finally {
      running = false
    }
    if (delay !== null) schedule(delay)
  }

  return {
    start: (delayMs = 1000) => schedule(delayMs),
    stop () {
      stopped = true
      clock.clearTimeout(timer)
    }
  }
}

module.exports = { createSync, BATCH, DRAIN_DELAY_MS }
