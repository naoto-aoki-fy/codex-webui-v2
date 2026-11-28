import { expect, test } from 'vitest'
import { validNotification, validResult } from '../../src/codex/wire.ts'
import type { Thread } from '../../src/protocol/generated/v2/Thread.ts'
import { pinnedSectionId, ThreadLists } from '../../src/state/thread-lists.ts'
import { parseThreadRoute, threadHash } from '../../src/state/thread-route.ts'

const pin = { id: pinnedSectionId, name: 'Pinned', appearance: null }
const thread = (id: string, overrides: Partial<Thread> = {}) => ({
  id, name: id, status: { type: 'idle' }, section: null, turns: [], ...overrides,
}) as Thread

test('merges metadata by native ID and preserves newer field notifications across overlapping snapshots', () => {
  const lists = new ThreadLists()
  const older = lists.begin()
  lists.setName('a', 'Canonical name')
  lists.setStatus('a', { type: 'active', activeFlags: ['waitingOnUserInput'] })
  lists.setSection('a', pin.id)
  lists.setReadState('a', { firstUnread: null, revision: 'seen' })
  lists.merge(thread('a'), older, { firstUnread: { type: 'threadStart' }, revision: 'older' })
  expect(lists.metadata.get('a')).toMatchObject({ name: 'Canonical name', status: { type: 'active' } })
  expect(lists.isPinned('a')).toBe(true)
  expect(lists.readState('a')?.revision).toBe('seen')
  const fresh = lists.begin()
  lists.merge(thread('a', { name: 'Fresh server name', section: pin }), fresh)
  lists.merge(thread('a', { name: 'Delayed old page' }), older)
  expect(lists.metadata.get('a')?.name).toBe('Fresh server name')
  expect(lists.metadata.size).toBe(1)
})

test('deduplicates membership, preserves server pin order and guards each list cursor separately', () => {
  const store = new ThreadLists()
  for (const id of ['a', 'b', 'c']) store.merge(thread(id, { section: id === 'c' ? null : pin }), store.begin())
  const { ordinary, pinned, archived, search } = store.pages
  ordinary.append(['a', 'c'], 'opaque')
  pinned.append(['b'], 'opaque')
  pinned.append(['a', 'b'], 'next')
  search.append(['a', 'c', 'c'], 'search')
  archived.append(['c'], 'archive')
  expect(store.ids('pinned', false)).toEqual(['b', 'a'])
  expect(store.ids('ordinary', false)).toEqual(['c'])
  expect(store.ids('search', false)).toEqual(['a', 'c'])
  expect([ordinary.cursor, pinned.cursor, archived.cursor, search.cursor]).toEqual(['opaque', 'next', 'archive', 'search'])
  pinned.append([], 'opaque')
  expect(pinned.cursor).toBe(null)
  expect(pinned.error).toContain('repeated')
  const older = store.begin()
  store.applyArchiveEvent('c', true)
  store.setArchived('c', false, older)
  expect(store.ids('ordinary', false)).toEqual([])
  expect(store.ids('archived', false)).toEqual(['c'])
  store.delete('c')
  store.merge(thread('c'), store.begin())
  expect(store.ids('archived', false)).toEqual([])
})

test('handles deep links, explicit home and malformed route values', () => {
  expect(parseThreadRoute('')).toBeUndefined()
  expect(parseThreadRoute('#/')).toBeNull()
  expect(parseThreadRoute(threadHash('native-id'))).toBe('native-id')
  expect(parseThreadRoute('#/thread/%61')).toBe('a')
  for (const invalid of ['#/thread/', '#/thread/%2F', '#/thread/%', '#/thread/a?secret=x', '#/other/a']) {
    expect(() => parseThreadRoute(invalid)).toThrow()
  }
})

test('rejects invalid section, lifecycle, search and read receipt data at the wire boundary', () => {
  expect(validResult('thread/section/move', { unexpected: 1 })).toBe(false)
  expect(validResult('thread/archive', {})).toBe(true)
  expect(validNotification('thread/section/changed', { threadId: 'a', sectionId: false })).toBe(false)
  expect(validNotification('thread/archived', { threadId: 'bad/path' })).toBe(false)
  expect(validResult('thread/search', { data: [{ thread: thread('a'), snippet: [] }], nextCursor: null })).toBe(false)
  expect(validResult('thread/list', { data: [thread('a')], nextCursor: null,
    readStates: { a: { firstUnread: { type: 'turn' }, revision: 'r1' } } })).toBe(false)
  expect(validNotification('thread/readState/changed', { threadId: 'a', readState: {
    firstUnread: { type: 'turn', turnId: 'turn' }, revision: 'r1',
  } })).toBe(true)
})
