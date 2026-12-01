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
