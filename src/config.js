'use strict'

const net = require('node:net')

const DEFAULT_SERVER = 'https://sailplan.net'

const schema = {
  type: 'object',
  properties: {
    serverUrl: {
      type: 'string',
      title: 'Sailplan server',
      description: 'Leave as is unless you run your own server.',
      default: DEFAULT_SERVER
    },
    deviceName: {
      type: 'string',
      title: 'Device name',
      description: 'The name shown in Sailplan.',
      default: 'Signal K'
    },
    movingIntervalSeconds: {
      type: 'number',
      title: 'Recording interval under way (seconds)',
      default: 10,
      minimum: 1,
      maximum: 600
    },
    stationaryIntervalSeconds: {
      type: 'number',
      title: 'Recording interval when stopped (seconds)',
      default: 60,
      minimum: 10,
      maximum: 3600
    },
    sendInstruments: {
      type: 'boolean',
      title: 'Send instrument data',
      description: 'Wind, depth, heading, speed through water, water temperature and engine. When off, only position, speed and course over ground are sent.',
      default: true
    }
  }
}

/** Hosts on the boat's own network, where plain http is acceptable. */
function isLocalHost (hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.local')) return true
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number)
    return a === 127 || a === 10 || (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)
  }
  return net.isIPv6(host) && (host === '::1' || /^f[cd]/.test(host) || host.startsWith('fe80:'))
}

/** The server URL without a trailing slash or `/api`. Throws if unsafe. */
function normaliseServerUrl (input) {
  let url
  try {
    url = new URL(String(input || DEFAULT_SERVER).trim())
  } catch {
    throw new Error('The Sailplan server address is not a valid URL')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
    throw new Error('The Sailplan server address must start with https://')
  }
  if (url.username || url.password) throw new Error('The Sailplan server address must not contain a password')
  return url.origin + url.pathname.replace(/\/+$/, '').replace(/\/api$/, '')
}

function clamp (value, fallback, min, max) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback
}

function readConfig (settings = {}) {
  return {
    serverUrl: normaliseServerUrl(settings.serverUrl),
    deviceName: String(settings.deviceName || '').trim().slice(0, 60) || 'Signal K',
    movingMs: clamp(settings.movingIntervalSeconds, 10, 1, 600) * 1000,
    stationaryMs: clamp(settings.stationaryIntervalSeconds, 60, 10, 3600) * 1000,
    sendInstruments: settings.sendInstruments !== false
  }
}

module.exports = { schema, readConfig, normaliseServerUrl, DEFAULT_SERVER }
