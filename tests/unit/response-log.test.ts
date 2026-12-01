import { expect, test } from 'vitest'
import { ResponseLog } from '../../src/diagnostics/response-log.ts'

test('retains the latest 500 entries and cumulatively counts consecutive streaming receives', () => {
  const log = new ResponseLog()
  log.start()
  for (let i = 0; i < 507; i++) log.reset('history-reload', 'private-thread')
  for (let i = 0; i < 1200; i++) log.stream('private-thread', 'private-turn', 'private-response', 3)
  const file = log.stop()!
  const { discardedEntries, entries } = JSON.parse(file.json)
  expect(entries).toHaveLength(500)
  expect(discardedEntries).toBe(8)
  expect(entries[0].sequence).toBe(9)
  expect(entries.at(-1)).toMatchObject({
    sequence: 508, event: 'stream', thread: 1, turn: 1, response: 1, streamReceives: 1200, streamCharacters: 3600,
  })
  expect(file.json).not.toContain('private-')
  log.stream('private-thread', 'private-turn', 'private-response', 3)
  expect(log.stop()).toEqual(file)
  log.start()
  expect(JSON.parse(log.stop()!.json)).toEqual({ discardedEntries: 0, entries: [] })
})

test('aggregates alternating fragments per response while preserving render and reset boundaries', () => {
  const log = new ResponseLog()
  log.start()
  for (let i = 0; i < 600; i++) {
    log.stream('thread', 'turn', 'first', 3)
    log.stream('thread', 'turn', 'second', 1)
  }
  const inspected = { elementExists: true, bodyHasText: true, text: 'private DOM text' }
  log.rendered('thread', 'turn', 'first', () => inspected)
  log.reset('history-reload', 'thread')
  log.rendered('thread', undefined, undefined, (_, item) => item === 'first'
    ? inspected : { elementExists: true, bodyHasText: false }, true)
  log.stream('thread', 'turn', 'first', 4)
  const { json } = log.stop()!
  const { discardedEntries, entries } = JSON.parse(json)
  expect(discardedEntries).toBe(0)
  expect(json).not.toContain(inspected.text)
  expect(entries).toMatchObject([
    { sequence: 1, event: 'stream', response: 1, streamReceives: 600, streamCharacters: 1800 },
    { sequence: 2, event: 'stream', response: 2, streamReceives: 600, streamCharacters: 600 },
    { sequence: 3, event: 'render', response: 1, elementExists: true, bodyHasText: true },
    { sequence: 4, event: 'display-reset', reason: 'history-reload' },
    { sequence: 5, event: 'render', response: 2, elementExists: true, bodyHasText: false },
    { sequence: 6, event: 'stream', response: 1, streamReceives: 601, streamCharacters: 1804 },
  ])
})
