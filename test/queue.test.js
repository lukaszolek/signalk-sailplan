'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createQueue } = require('../src/queue')
const { fakeClock, tmpDir, T0 } = require('./helpers')

function setup (t, options = {}) {
  const dir = tmpDir(t)
  const clock = fakeClock()
  const open = () => createQueue({ dir, clock, segmentRecords: 3, ...options })
  const segments = () => fs.readdirSync(dir).filter((f) => f.startsWith('seg-')).sort()
  return { dir, clock, open, segments }
}

const fill = (queue, from, to) => {
  for (let i = from; i <= to; i++) queue.append({ ts: T0 + i })
}
const ids = (batch) => batch.items.map((item) => item.record.ts - T0)

test('first in, first out, across segments and restarts', (t) => {
  const { open, segments } = setup(t)
  let queue = open()
  fill(queue, 1, 8)
  assert.equal(segments().length, 3)
  const first = queue.peek(4)
  assert.deepEqual(ids(first), [1, 2, 3, 4])
  queue.ack(first.position)
  assert.equal(segments().length, 2, 'the sent segment is deleted')
  queue.close()

  queue = open()
  assert.equal(queue.count(), 4)
  assert.deepEqual(ids(queue.peek(100)), [5, 6, 7, 8])
  queue.ack(queue.peek(100).position)
  assert.equal(queue.count(), 0)
  fill(queue, 9, 9)
  queue.close()
  queue = open()
  assert.deepEqual(ids(queue.peek(100)), [9])
})

test('acknowledging does not rewrite segments', (t) => {
  const { dir, open, segments } = setup(t, { segmentRecords: 100 })
  const queue = open()
  fill(queue, 1, 5)
  const before = fs.readFileSync(path.join(dir, segments()[0]), 'utf8')
  queue.ack(queue.peek(2).position)
  assert.equal(fs.readFileSync(path.join(dir, segments()[0]), 'utf8'), before)
  assert.deepEqual(ids(queue.peek(100)), [3, 4, 5])
})

test('survives a torn last line and a corrupt line', (t) => {
  const { dir, open, segments } = setup(t, { segmentRecords: 100 })
  let queue = open()
  fill(queue, 1, 2)
  queue.close()
  const file = path.join(dir, segments()[0])
  fs.appendFileSync(file, '\0\0\0\n{"ts":17')
  queue = open()
  assert.deepEqual(ids(queue.peek(100)), [1, 2])
  fill(queue, 3, 3)
  assert.deepEqual(ids(queue.peek(100)), [1, 2, 3])
  queue.ack(queue.peek(100).position)
  assert.equal(queue.count(), 0)
})

test('a lost or broken cursor only causes samples to be sent again', (t) => {
  const { dir, open } = setup(t, { segmentRecords: 100 })
  let queue = open()
  fill(queue, 1, 4)
  queue.ack(queue.peek(2).position)
  queue.close()
  fs.writeFileSync(path.join(dir, 'cursor.json'), '{')
  queue = open()
  assert.deepEqual(ids(queue.peek(100)), [1, 2, 3, 4])
})

test('drops the oldest samples over the size cap, with a warning', (t) => {
  const dropped = []
  const { open } = setup(t, { maxBytes: 200, onDrop: (n) => dropped.push(n) })
  const queue = open()
  fill(queue, 1, 20)
  assert.ok(dropped.length > 0)
  const left = ids(queue.peek(100))
  assert.equal(left.at(-1), 20)
  assert.equal(left.length + dropped.reduce((a, b) => a + b), 20)
})

test('a position taken before the cap dropped its segment removes nothing else', (t) => {
  const { open } = setup(t, { maxBytes: 200 })
  const queue = open()
  fill(queue, 1, 3)
  const batch = queue.peek(3)
  fill(queue, 4, 20)
  const before = queue.count()
  queue.ack(batch.position)
  assert.equal(queue.count(), before)
})

test('drops samples older than 30 days', (t) => {
  const dropped = []
  const { clock, open } = setup(t, { onDrop: (n) => dropped.push(n) })
  const queue = open()
  fill(queue, 1, 3)
  clock.skip(30 * 24 * 3600_000 + 1000)
  queue.prune()
  assert.deepEqual(dropped, [3])
  assert.equal(queue.count(), 0)
})

test('syncs to disk in batches', (t) => {
  let syncs = 0
  const counting = { ...fs, fsyncSync: (fd) => { syncs++; fs.fsyncSync(fd) } }
  const { open } = setup(t, { segmentRecords: 100, fs: counting })
  const queue = open()
  fill(queue, 1, 25)
  assert.equal(syncs, 2)
  queue.close()
  assert.equal(syncs, 3)
})
