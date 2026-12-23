'use strict'

/**
 * Durable first-in, first-out queue of samples.
 *
 * Samples are appended as JSON lines to numbered segment files. Sent samples
 * are tracked by a tiny cursor file, and a segment is deleted once all of it
 * has been sent: the queue is never rewritten, which spares the SD card. If
 * the cursor is lost, samples are sent again and the server ignores the
 * duplicates.
 */

const nodeFs = require('node:fs')
const path = require('node:path')
const { isPlausibleTime } = require('./clock')

const SEGMENT_RE = /^seg-(\d{10})\.jsonl$/
const CURSOR = 'cursor.json'

function createQueue ({
  dir,
  clock,
  fs = nodeFs,
  maxBytes = 100 * 1024 * 1024,
  maxAgeMs = 30 * 24 * 3600_000,
  segmentRecords = 200,
  fsyncEvery = 10,
  fsyncMs = 30_000,
  onDrop = () => {}
}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  /** @type {{id: number, lines: number, bytes: number, newestTs: number}[]} */
  const segments = []
  /** Lines of the oldest segment already sent. */
  let done = 0
  let lastId = 0
  let fd = null
  let unsynced = 0
  let lastSync = clock.mono()
  let cache = null

  const file = (id) => path.join(dir, `seg-${String(id).padStart(10, '0')}.jsonl`)

  function parse (line) {
    try {
      const record = JSON.parse(line)
      return record && Number.isFinite(record.ts) ? record : null
    } catch {
      return null
    }
  }

  function linesOf (segment) {
    if (cache && cache.id === segment.id && cache.lines.length === segment.lines) return cache.lines
    const lines = fs.readFileSync(file(segment.id), 'utf8').split('\n')
    lines.pop()
    cache = { id: segment.id, lines }
    return lines
  }

  function load () {
    const ids = fs.readdirSync(dir)
      .map((name) => SEGMENT_RE.exec(name))
      .filter(Boolean)
      .map((match) => Number(match[1]))
      .sort((a, b) => a - b)
    for (const id of ids) {
      let data = fs.readFileSync(file(id))
      const end = data.lastIndexOf(10) + 1
      if (end < data.length) {
        // Power was lost in the middle of a write: cut off the torn line.
        fs.truncateSync(file(id), end)
        data = data.subarray(0, end)
      }
      if (data.length === 0) {
        fs.unlinkSync(file(id))
        continue
      }
      const lines = data.toString('utf8').split('\n')
      lines.pop()
      let newestTs = 0
      for (let i = lines.length - 1; i >= 0 && !newestTs; i--) {
        const record = parse(lines[i])
        if (record) newestTs = record.ts
      }
      segments.push({ id, lines: lines.length, bytes: data.length, newestTs })
      lastId = id
    }
    try {
      const cursor = JSON.parse(fs.readFileSync(path.join(dir, CURSOR), 'utf8'))
      if (segments[0] && cursor.seg === segments[0].id && Number.isInteger(cursor.done)) {
        done = Math.min(Math.max(cursor.done, 0), segments[0].lines)
      }
    } catch {
      // No cursor: send the oldest segment from its start.
    }
  }

  function saveCursor () {
    const target = path.join(dir, CURSOR)
    if (!segments.length) return
    fs.writeFileSync(`${target}.tmp`, JSON.stringify({ seg: segments[0].id, done }), { mode: 0o600 })
    fs.renameSync(`${target}.tmp`, target)
  }

  function sync () {
    if (fd !== null && unsynced > 0) fs.fsyncSync(fd)
    unsynced = 0
    lastSync = clock.mono()
  }

  function closeActive () {
    if (fd === null) return
    sync()
    fs.closeSync(fd)
    fd = null
  }

  function removeOldest () {
    const segment = segments[0]
    if (segments.length === 1) closeActive()
    // The cursor goes first: it must never apply to a later segment.
    fs.rmSync(path.join(dir, CURSOR), { force: true })
    fs.unlinkSync(file(segment.id))
    segments.shift()
    cache = null
    done = 0
  }

  function count () {
    return segments.reduce((sum, s) => sum + s.lines, 0) - done
  }

  /** Enforces the size and age limits, dropping the oldest samples. */
  function prune () {
    let dropped = 0
    const now = clock.now()
    let bytes = segments.reduce((sum, s) => sum + s.bytes, 0)
    while (segments.length) {
      const oldest = segments[0]
      const tooOld = isPlausibleTime(now) && oldest.newestTs > 0 && now - oldest.newestTs > maxAgeMs
      // The segment being written is never dropped for size alone.
      const tooBig = bytes > maxBytes && segments.length > 1
      if (!tooOld && !tooBig) break
      dropped += oldest.lines - done
      bytes -= oldest.bytes
      removeOldest()
    }
    if (dropped > 0) {
      saveCursor()
      onDrop(dropped)
    }
  }

  function append (record) {
    const line = Buffer.from(JSON.stringify(record) + '\n')
    let segment = segments[segments.length - 1]
    if (segment && fd === null && segment.lines < segmentRecords) {
      fd = fs.openSync(file(segment.id), 'a', 0o600)
    }
    let rotated = false
    if (!segment || segment.lines >= segmentRecords) {
      closeActive()
      // Delete a finished segment that has been sent completely.
      if (segments.length === 1 && done >= segments[0].lines) removeOldest()
      // Ids only grow, so an old `peek` position never matches a new segment.
      const id = lastId = Math.max(lastId + 1, Math.floor(clock.now() / 1000))
      segment = { id, lines: 0, bytes: 0, newestTs: 0 }
      fd = fs.openSync(file(id), 'a', 0o600)
      segments.push(segment)
      rotated = true
    }
    try {
      for (let written = 0; written < line.length;) {
        written += fs.writeSync(fd, line, written)
      }
    } catch (error) {
      // Disk full: remove any partial line so later appends stay readable.
      try { fs.ftruncateSync(fd, segment.bytes) } catch {}
      throw error
    }
    segment.lines += 1
    segment.bytes += line.length
    segment.newestTs = Math.max(segment.newestTs, record.ts)
    cache = null
    unsynced += 1
    if (unsynced >= fsyncEvery || clock.mono() - lastSync >= fsyncMs) sync()
    if (rotated) prune()
  }

  /**
   * The oldest unsent samples. Pass `position` of an item (or of the result)
   * to `ack` once the server has stored everything up to it.
   *
   * @returns {{items: {record: any, position: {seg: number, line: number}}[], position: {seg: number, line: number}|null}}
   */
  function peek (limit) {
    const items = []
    let position = null
    for (let s = 0; s < segments.length && items.length < limit; s++) {
      const segment = segments[s]
      const lines = linesOf(segment)
      for (let i = s === 0 ? done : 0; i < lines.length && items.length < limit; i++) {
        position = { seg: segment.id, line: i }
        const record = parse(lines[i])
        if (record) items.push({ record, position })
      }
    }
    return { items, position }
  }

  /** Forgets everything up to and including `position`. */
  function ack (position) {
    if (!position) return
    while (segments.length && segments[0].id < position.seg) removeOldest()
    if (segments.length && segments[0].id === position.seg) {
      done = Math.max(done, Math.min(position.line + 1, segments[0].lines))
      const finished = done >= segments[0].lines
      if (finished && (segments.length > 1 || segments[0].lines >= segmentRecords)) removeOldest()
    }
    saveCursor()
  }

  function clear () {
    while (segments.length) removeOldest()
  }

  load()
  prune()

  return { append, peek, ack, count, prune, clear, flush: sync, close: closeActive }
}

module.exports = { createQueue }
