import { expect, test } from 'vitest'
import { validNotification, validResult } from '../../src/codex/wire.ts'
import type { Thread } from '../../src/protocol/generated/v2/Thread.ts'
import { forkTitle, pinnedSectionId, ThreadLists } from '../../src/state/thread-lists.ts'
import { newThreadHash, parseNewThreadRoute, parseThreadRoute, threadHash } from '../../src/state/thread-route.ts'

const pin = { id: pinnedSectionId, name: 'Pinned', appearance: null }
const thread = (id: string, overrides: Partial<Thread> = {}) => ({
  id, name: id, status: { type: 'idle' }, section: null, turns: [], ...overrides,
}) as Thread

test.each([
  ['Design Notes', 'Ignored preview', 'Fork: Design Notes'],
  ['Fork: Design Notes', '', 'Fork[2]: Design Notes'],
  ['Fork[9]: Design Notes', '', 'Fork[10]: Design Notes'],
  ['Design Notes on Fork: behavior', '', 'Fork: Design Notes on Fork: behavior'],
  ['Fork: Design Notes on Fork[7]: behavior', '', 'Fork[2]: Design Notes on Fork[7]: behavior'],
  [null, 'Design Notes from preview', 'Fork: Design Notes from preview'],
  ['', 'Fork[2]: Design Notes from preview', 'Fork[3]: Design Notes from preview'],
  [null, '', 'Fork: New thread'],
])('derives the fork title from name %j and preview %j', (name, preview, expected) => {
  expect(forkTitle({ name, preview })).toBe(expected)
})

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

test('round-trips new thread targets with spaces, Japanese characters and fragment delimiters', () => {
  const cwd = { cwd: '/work/日本 #1/plus+ space/' }
  const project = { project: '日本 #1+&' }
  expect(newThreadHash(cwd)).toBe('#/new?cwd=%2Fwork%2F%E6%97%A5%E6%9C%AC%20%231%2Fplus%2B%20space%2F')
  expect(parseNewThreadRoute(new URL(newThreadHash(cwd), 'https://webui.example/').hash)).toEqual(cwd)
  expect(parseNewThreadRoute(newThreadHash(project))).toEqual(project)
  const both = { ...cwd, ...project }
  expect(parseNewThreadRoute(new URL(newThreadHash(both), 'https://webui.example/').hash)).toEqual(both)
  expect(parseNewThreadRoute('#/new?project=a&cwd=b')).toEqual({ project: 'a', cwd: 'b' })
  expect(parseNewThreadRoute(newThreadHash(null))).toBeNull()
  expect(parseNewThreadRoute('#/thread/native-id')).toBeUndefined()
  for (const invalid of ['#/new?cwd=', '#/new?cwd=%', '#/new?cwd=/app#1', '#/new?project=a&project=b', '#/new?cwd=b&extra=c']) {
    expect(() => parseNewThreadRoute(invalid)).toThrow()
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

test('sorts displayed titles and dates as pages are added, resolving ties by native ID', () => {
  const lists = new ThreadLists()
  const { ordinary } = lists.pages
  const add = (threads: Thread[], cursor: string | null) => {
    for (const thread of threads) lists.merge(thread, lists.begin())
    ordinary.append(threads.map(thread => thread.id), cursor)
  }
  const sorted = (order: Parameters<ThreadLists['sortOrdinary']>[1]) => lists.sortOrdinary(lists.ids('ordinary', false), order)
  add([
    thread('z', { name: 'First', preview: 'Ignored preview', updatedAt: 5, createdAt: 1 }),
    thread('a', { name: '', preview: 'First', updatedAt: 5, createdAt: 1 }),
  ], 'next')
  expect(sorted('title-asc')).toEqual(['a', 'z'])
  add([
    thread('preview', { name: null, preview: 'Earlier', updatedAt: 3, createdAt: 2 }),
    thread('unnamed', { name: null, preview: '', updatedAt: 4, createdAt: 3 }),
  ], null)
  expect(sorted('title-asc')).toEqual(['preview', 'a', 'z', 'unnamed'])
  expect(sorted('title-desc')).toEqual(['unnamed', 'a', 'z', 'preview'])
  expect(sorted('updated-desc')).toEqual(['a', 'z', 'unnamed', 'preview'])
  expect(sorted('updated-asc')).toEqual(['preview', 'unnamed', 'a', 'z'])
  expect(sorted('created-desc')).toEqual(['unnamed', 'preview', 'a', 'z'])
  expect(sorted('created-asc')).toEqual(['a', 'z', 'preview', 'unnamed'])
})

test('uses SQLite display titles and never falls back to native previews for SQLite rows', () => {
  const lists = new ThreadLists()
  for (const [id, name] of [['unnamed', null], ['titled', 'Indexed title']] as const) {
    lists.mergeRow({ id, name, cwd: '/workspace', createdAt: 1, updatedAt: 2 }, lists.begin())
    lists.merge(thread(id, { name: null, preview: '会話本文' }), lists.begin())
  }
  expect(lists.displayThread('unnamed')?.title).toBe('New thread')
  expect(lists.displayThread('titled')?.title).toBe('Indexed title')
  expect(lists.sortOrdinary(['unnamed', 'titled'], 'title-asc', false, true)).toEqual(['titled', 'unnamed'])
  lists.setName('unnamed', 'Renamed')
  expect(lists.displayThread('unnamed')?.title).toBe('Renamed')
})

test('groups exact cwd paths and orders groups independently of their row order', () => {
  const lists = new ThreadLists()
  for (const row of [
    thread('low', { cwd: '/a/repo', name: 'A', updatedAt: 1 }),
    thread('high', { cwd: '/a/repo', name: 'Z', updatedAt: 8 }),
    thread('tie', { cwd: '/b/repo', name: 'B', updatedAt: 8 }),
    thread('latest', { cwd: '/c/repo', name: 'C', updatedAt: 9 }),
    thread('case', { cwd: '/a/Repo', name: 'D', updatedAt: 2 }),
  ]) lists.merge(row, lists.begin())
  const sorted = lists.sortOrdinary([...lists.metadata.keys()], 'title-asc')
  const groups = (order: Parameters<ThreadLists['groupByCwd']>[1]) =>
    lists.groupByCwd(sorted, order).map(({ cwd, ids }) => [cwd, ids])
  expect(groups('recent')).toEqual([
    ['/c/repo', ['latest']], ['/a/repo', ['low', 'high']], ['/b/repo', ['tie']], ['/a/Repo', ['case']],
  ])
  expect(groups('path-asc').map(([path]) => path)).toEqual(['/a/Repo', '/a/repo', '/b/repo', '/c/repo'])
  expect(groups('path-desc').map(([path]) => path)).toEqual(['/c/repo', '/b/repo', '/a/repo', '/a/Repo'])
})
