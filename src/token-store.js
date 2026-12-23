'use strict'

const nodeFs = require('node:fs')
const path = require('node:path')

/**
 * The device token, readable only by the user Signal K runs as. It is tied to
 * the server that issued it and never sent anywhere else.
 */
function createTokenStore ({ dir, fs = nodeFs }) {
  const file = path.join(dir, 'token.json')

  /**
   * After a revocation only `server` remains, so that queued samples are never
   * sent to a different server.
   *
   * @returns {{token?: string, deviceId?: unknown, server: string}|null}
   */
  function load () {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      return data && typeof data.server === 'string' ? data : null
    } catch {
      return null
    }
  }

  function save (data) {
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${file}.tmp`
    fs.rmSync(tmp, { force: true })
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, JSON.stringify(data))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
    fs.chmodSync(file, 0o600)
  }

  return { load, save }
}

module.exports = { createTokenStore }
