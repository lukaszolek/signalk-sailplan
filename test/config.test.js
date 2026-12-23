'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { readConfig, normaliseServerUrl } = require('../src/config')

test('defaults', () => {
  assert.deepEqual(readConfig({}), {
    serverUrl: 'https://sailplan.net',
    deviceName: 'Signal K',
    movingMs: 10_000,
    stationaryMs: 60_000,
    sendInstruments: true
  })
})

test('requires https except on the local network', () => {
  assert.equal(normaliseServerUrl('https://example.org/api/'), 'https://example.org')
  for (const url of ['http://localhost:8000', 'http://127.0.0.1', 'http://192.168.1.4:8000', 'http://10.0.0.2', 'http://172.20.1.1', 'http://boat.local', 'http://[::1]:8000']) {
    assert.doesNotThrow(() => normaliseServerUrl(url), url)
  }
  for (const url of ['http://sailplan.net', 'http://172.32.0.1', 'http://fcbarcelona.com', 'ftp://localhost', 'https://a:b@sailplan.net', 'nonsense']) {
    assert.throws(() => normaliseServerUrl(url), url)
  }
})
