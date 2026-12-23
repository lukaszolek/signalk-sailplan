'use strict'

/**
 * HTTP calls to the Sailplan API. Every request has a timeout and can be
 * aborted all at once when the plugin stops. Errors never include headers, so
 * the token cannot end up in a log.
 */
function createClient ({ baseUrl, fetch, clock, timeoutMs = 20_000 }) {
  const inFlight = new Set()

  /**
   * @returns {Promise<{status: number, body: any, retryAfterMs: number|null}>}
   * Rejects on network errors, redirects and timeouts.
   */
  async function post (route, body, token) {
    const controller = new AbortController()
    inFlight.add(controller)
    const timer = clock.setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (token) headers.Authorization = `Bearer ${token}`
      const response = await fetch(`${baseUrl}/api${route}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'error'
      })
      let data = null
      try {
        data = await response.json()
      } catch (error) {
        if (controller.signal.aborted) throw error
      }
      return { status: response.status, body: data, retryAfterMs: retryAfter(response) }
    } finally {
      clock.clearTimeout(timer)
      inFlight.delete(controller)
    }
  }

  function retryAfter (response) {
    const value = response.headers && response.headers.get('retry-after')
    if (!value) return null
    const seconds = Number(value)
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - clock.now()
    return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 3600_000) : null
  }

  function abortAll () {
    for (const controller of inFlight) controller.abort()
  }

  return { post, abortAll }
}

/** Exponential backoff with jitter: about 2 s, 4 s, 8 s ... up to 5 minutes. */
function backoffMs (failures, random = Math.random) {
  const ceiling = Math.min(300_000, 2000 * 2 ** Math.min(failures - 1, 20))
  return Math.round(ceiling * (0.5 + random() / 2))
}

module.exports = { createClient, backoffMs }
