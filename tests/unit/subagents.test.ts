import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AppState } from '../../src/state/app.ts'
import { Conversation } from '../../src/state/conversation.ts'
import { subagentTargets } from '../../src/state/subagents.ts'
import type { Thread } from '../../src/protocol/generated/v2/Thread.ts'
import type { ThreadItem } from '../../src/protocol/generated/v2/ThreadItem.ts'
import { MockTransport } from './mock-transport.ts'

const thread = (id: string, extras = {}) => ({ id, name: id, status: { type: 'idle' }, ...extras })
const spawnSource = (parent: string, path: string) => ({
  subAgent: { thread_spawn: { parent_thread_id: parent, agent_path: path } },
})
const parent = thread('parent', { canAcceptDirectInput: true })
const child = thread('alpha', { parentThreadId: 'parent', source: spawnSource('parent', '/root/alpha') })
const grandchild = thread('beta', { parentThreadId: 'alpha', source: spawnSource('alpha', '/root/alpha/beta') })
const turnPage = (data: object[] = [], nextCursor: string | null = null) => ({ data, nextCursor })
const resumed = (record: object = parent, data: object[] = []) => ({ thread: record, initialTurnsPage: turnPage(data) })
const collab = (tool: string, ids: string[], agentsStates?: object, id = tool) => ({
  id, tool, type: 'collabAgentToolCall', status: 'completed', receiverThreadIds: ids, agentsStates,
})
const turn = (id: string, status: string, items: object[] = []) => ({ id, status, items, itemsView: 'full' })

beforeEach(() => {
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  })
})
afterEach(() => vi.unstubAllGlobals())

function fixture() {
  const sockets: MockTransport[] = []
  const app = new AppState(() => {
    const socket = new MockTransport()
    sockets.push(socket)
    return socket
  })
  const lists = (socket: MockTransport) => socket.sent.filter(frame =>
    frame.method === 'thread/list' && !!(frame.params as { ancestorThreadId?: string }).ancestorThreadId)
  async function connect(selected = parent, endpoint?: string) {
    if (endpoint) app.prepareEndpoint(endpoint).save()
    const connected = app.connect(endpoint ? 'settings' : 'join')
    const socket = sockets.at(-1)!
    await vi.waitFor(() => expect(socket.sent.some(frame => frame.method === 'initialize')).toBe(true))
    socket.reply('initialize', { userAgent: 'fixture' })
    await vi.waitFor(() => expect(socket.sent.some(frame => frame.method === 'thread/loaded/list')).toBe(true))
    socket.reply('thread/loaded/list', turnPage())
    if (app.activeId) socket.reply('thread/resume', resumed(selected))
    await connected
    return socket
  }
  function item(socket: MockTransport, item: object, threadId = 'parent', turnId = 'parent-turn') {
    socket.receive({ method: 'item/completed', params: { threadId, turnId, item } })
  }
  return { app, connect, lists, item }
}

test('fetches all non-archived descendants with native cursors and retries empty and failed loads', async () => {
  const { app, connect, lists } = fixture()
  await app.select('parent')
  const socket = await connect()
  expect(app.subagentRows).toBeUndefined()
  app.toggleSubagents()
  expect(app.subagents.status).toBe('loading')
  expect(app.subagentRows).toBeUndefined()
  expect(lists(socket)[0].params).toEqual({
    ancestorThreadId: 'parent', archived: false, modelProviders: [],
    sourceKinds: ['subAgentThreadSpawn'], cursor: null, limit: 40,
  })
  socket.reply('thread/list', turnPage([child], 'older'))
  await vi.waitFor(() => expect(lists(socket)).toHaveLength(2))
  expect(lists(socket)[1].params).toMatchObject({ cursor: 'older', ancestorThreadId: 'parent' })
  socket.receive({ id: lists(socket)[1].id, error: { code: -32603, message: 'Fixture failure' } })
  await vi.waitFor(() => expect(app.subagents.status).toBe('error'))
  expect(app.subagentRows).toBeUndefined()
  const retry = app.loadSubagents()
  socket.reply('thread/list', turnPage())
  await retry
  expect(app.subagentRows).toEqual([])
  const refresh = app.loadSubagents()
  socket.reply('thread/list', turnPage([child], 'next'))
  await vi.waitFor(() => expect(lists(socket)).toHaveLength(5))
  socket.reply('thread/list', turnPage([grandchild, child]))
  await refresh
  expect(app.subagentRows?.map(row => row.name)).toEqual(['/root/alpha', '/root/alpha/beta'])
  expect(socket.sent.filter(frame => frame.method === 'thread/resume').map(frame => frame.params)).toEqual([
    expect.objectContaining({ threadId: 'parent' }),
  ])
  expect(socket.sent.filter(frame => frame.method === 'thread/turns/list').map(frame => frame.params)).toEqual([
    expect.objectContaining({ threadId: 'alpha', limit: 1, itemsView: 'summary' }),
    expect.objectContaining({ threadId: 'beta', limit: 1, itemsView: 'summary' }),
  ])
  socket.disconnect()
})

test('keeps every wait destination after a partial completion and accepts older events without IDs', () => {
  const conversation = new Conversation()
  const started = collab('wait', ['alpha', 'beta', 'alpha', 'bad/id']) as ThreadItem
  const completed = collab('wait', ['beta'], { beta: { status: 'completed' } }) as ThreadItem
  conversation.updateItem('turn', started, false)
  conversation.updateItem('turn', completed, true)
  expect(subagentTargets(conversation.turns.get('turn')?.items.get('wait')?.item)).toEqual(['alpha', 'beta'])
  expect(subagentTargets({ type: 'subAgentActivity', agentThreadId: 'beta' } as ThreadItem)).toEqual(['beta'])
  expect(subagentTargets({ type: 'subAgentActivity' } as ThreadItem)).toEqual([])
  expect(subagentTargets({ type: 'collabAgentToolCall' } as ThreadItem)).toEqual([])
})

test('separates launch from child results and preserves evidence when reads arrive late or after reconnect', async () => {
  const { app, connect, lists, item } = fixture()
  await app.select('parent')
  const socket = await connect()
  item(socket, collab('spawnAgent', ['alpha'], { alpha: { status: 'pendingInit' } }))
  item(socket, collab('spawnAgent', ['beta'], undefined, 'spawn-beta'))
  const running = { ...grandchild, status: { type: 'active', activeFlags: [] } }
  app.toggleSubagents()
  socket.reply('thread/list', turnPage([child, running]))
  await vi.waitFor(() => expect(app.subagentRows?.map(row => row.status)).toEqual(['Starting', 'Running']))
  const alphaRead = socket.sent.find(frame => frame.method === 'thread/turns/list'
    && (frame.params as { threadId: string }).threadId === 'alpha')!
  socket.receive({ id: alphaRead.id, result: turnPage() })
  const reload = app.loadSubagents()
  item(socket, collab('wait', ['alpha', 'beta'], {
    alpha: { status: 'completed', message: 'First result <em>as text</em>' },
    beta: { status: 'running' },
  }))
  socket.receive({ method: 'thread/status/changed', params: { threadId: 'alpha', status: { type: 'idle' } } })
  socket.reply('thread/list', turnPage([{ ...child, status: running.status }, running]))
  await reload
  expect(app.subagentRows).toMatchObject([
    { id: 'alpha', status: 'Completed', excerpt: 'First result <em>as text</em>' },
    { id: 'beta', status: 'Running' },
  ])
  const delayed = socket.sent.filter(frame => frame.method === 'thread/turns/list').at(-1)!
  const oldRequest = app.loadSubagents()
  expect(lists(socket)).toHaveLength(3)
  const replacement = await connect()
  expect(lists(replacement)).toHaveLength(1)
  expect(app.subagents.open).toBe(true)
  socket.receive({ id: delayed.id, result: turnPage([turn('old', 'failed')]) })
  socket.reply('thread/list', turnPage([thread('wrong')]))
  await oldRequest
  replacement.reply('thread/list', turnPage([child, running]))
  await vi.waitFor(() => expect(app.subagentRows?.map(row => row.status)).toEqual(['Completed', 'Running']))
  const staleTurn = replacement.sent.find(frame => frame.method === 'thread/turns/list'
    && (frame.params as { threadId: string }).threadId === 'beta')!
  item(replacement, { id: 'end', type: 'subAgentActivity', kind: 'interrupted', agentThreadId: 'beta', agentPath: '/root/beta' })
  expect(app.subagentRows?.[1].status).toBe('Interrupted')
  replacement.receive({ method: 'turn/completed', params: { threadId: 'beta', turn: turn('child-turn', 'failed', [
    { id: 'result', type: 'agentMessage', phase: 'final_answer', text: 'Child failed result' },
  ]) } })
  replacement.receive({ id: staleTurn.id, result: turnPage([turn('child-turn', 'inProgress')]) })
  await Promise.resolve()
  expect(app.subagentRows?.[1]).toMatchObject({ status: 'Failed', excerpt: 'Child failed result' })
  replacement.disconnect()
})

test('retains a confirmed outcome for the same turn and advances when a newer turn appears', async () => {
  const { app, connect } = fixture()
  await app.select('parent')
  const socket = await connect()
  app.toggleSubagents()
  socket.reply('thread/list', turnPage([child]))
  await vi.waitFor(() => expect(app.subagentRows).toHaveLength(1))
  const completed = turn('first', 'completed', [{ id: 'answer', type: 'agentMessage', text: 'First result' }])
  socket.receive({ method: 'turn/completed', params: { threadId: 'alpha', turn: completed } })
  expect(app.subagentRows?.[0]).toMatchObject({ status: 'Completed', excerpt: 'First result' })

  const next = await connect()
  next.reply('thread/list', turnPage([child]))
  await vi.waitFor(() => expect(app.subagentRows).toHaveLength(1))
  next.reply('thread/turns/list', turnPage([turn('first', 'inProgress')]))
  await vi.waitFor(() => expect(app.subagents.turns?.has('alpha')).toBe(true))
  expect(app.subagentRows?.[0]).toMatchObject({ status: 'Completed', excerpt: 'First result' })

  const opening = app.select('alpha')
  next.reply('thread/resume', resumed(child, [completed]))
  await opening
  await app.select('parent')
  app.toggleSubagents()
  next.reply('thread/list', turnPage([child]))
  await vi.waitFor(() => expect(app.subagentRows).toHaveLength(1))
  next.reply('thread/turns/list', turnPage([turn('second', 'inProgress')]))
  await vi.waitFor(() => expect(app.subagentRows?.[0]).toMatchObject({ status: 'Running', excerpt: 'First result' }))
  next.receive({ method: 'turn/started', params: { threadId: 'alpha', turn: turn('second', 'inProgress') } })

  const refresh = app.loadSubagents()
  next.reply('thread/list', turnPage([child]))
  await refresh
  next.reply('thread/turns/list', turnPage([turn('second', 'failed')]))
  await vi.waitFor(() => expect(app.subagentRows?.[0].status).toBe('Failed'))
  const replacement = await connect()
  replacement.reply('thread/list', turnPage([child]))
  await vi.waitFor(() => expect(app.subagentRows).toHaveLength(1))
  replacement.reply('thread/turns/list', turnPage([turn('second', 'inProgress')]))
  await vi.waitFor(() => expect(app.subagents.turns?.has('alpha')).toBe(true))
  expect(app.subagentRows?.[0].status).toBe('Failed')
  replacement.disconnect()
})

test('does not reapply an earlier wait result from the enclosing turn completion', async () => {
  const { app, connect, item } = fixture()
  await app.select('parent')
  const socket = await connect()
  const wait = collab('wait', ['alpha'], { alpha: { status: 'running' } })
  item(socket, wait)
  app.toggleSubagents()
  socket.reply('thread/list', turnPage([child]))
  await vi.waitFor(() => expect(app.subagentRows?.[0].status).toBe('Running'))
  socket.receive({ method: 'turn/completed', params: { threadId: 'alpha', turn: turn('child-turn', 'interrupted') } })
  expect(app.subagentRows?.[0].status).toBe('Interrupted')
  socket.receive({ method: 'turn/completed', params: { threadId: 'parent', turn: turn('parent-turn', 'completed', [wait]) } })
  expect(app.subagentRows?.[0].status).toBe('Interrupted')
  socket.disconnect()
})

test('retires same-connection list reads upon changing selection and drops state on endpoint changes', async () => {
  const { app, connect, lists, item } = fixture()
  await app.select('parent')
  const socket = await connect()
  app.toggleSubagents()
  const retired = lists(socket)[0]
  const opening = app.select('alpha')
  socket.reply('thread/resume', resumed(child))
  await opening
  expect(app.parentThreadId).toBe('parent')
  app.toggleSubagents()
  socket.receive({ id: retired.id, result: turnPage([thread('wrong')], 'old-cursor') })
  socket.reply('thread/list', turnPage([grandchild]))
  await vi.waitFor(() => expect(app.subagentRows?.[0]?.id).toBe('beta'))
  expect(lists(socket)).toHaveLength(2)
  item(socket, { id: 'live', type: 'subAgentActivity', kind: 'started', agentThreadId: 'stranger', agentPath: '/old/name' })
  expect(app.subagentName('stranger')).toBe('/old/name')
  const replacement = await connect(parent, 'ws://different.test/codex')
  expect(app.subagents.open).toBe(false)
  expect(app.subagentName('stranger')).toBe('stranger')
  expect(app.threads.has('wrong')).toBe(false)
  replacement.disconnect()
})

test.each([
  thread('alpha', { parentThreadId: 'parent', canAcceptDirectInput: false }),
  child,
])('blocks direct input from a child with restricted capability or a managed path', async record => {
  const { app, connect } = fixture()
  const socket = await connect()
  const opening = app.select('alpha', true)
  socket.reply('thread/resume', resumed(record))
  await opening
  app.setDraft('alpha', 'Preserved draft')
  expect(app.active?.historyLoaded).toBe(true)
  expect(app.parentThreadId).toBe('parent')
  expect(app.subagentViewOnly).toBe(true)
  expect(app.canSend).toBe(false)
  expect(app.canSteer).toBe(false)
  await app.submit()
  expect(socket.sent.some(frame => frame.method === 'turn/start')).toBe(false)
  socket.receive({ method: 'turn/started', params: { threadId: 'alpha', turn: turn('running', 'inProgress') } })
  expect(app.canStop).toBe(false)
  socket.disconnect()
})

test('keeps an observed managed path when opening a child with older metadata', async () => {
  const { app, connect } = fixture()
  const socket = await connect()
  const openingParent = app.select('parent')
  const previousActivity = { id: 'past', type: 'subAgentActivity', kind: 'started', agentThreadId: 'beta', agentPath: '/root/alpha/beta' }
  socket.reply('thread/resume', resumed(parent, [turn('past-turn', 'completed', [previousActivity])]))
  await openingParent
  const openingChild = app.select('beta')
  socket.reply('thread/resume', resumed(thread('beta', { parentThreadId: 'alpha' })))
  await openingChild
  expect(app.parentThreadId).toBe('alpha')
  expect(app.subagentViewOnly).toBe(true)
  expect(app.active?.acceptsInput).toBe(false)
  socket.disconnect()
})

test('keeps pending questions and approvals bound to their original requests across navigation', async () => {
  const { app, connect } = fixture()
  await app.select('parent')
  const socket = await connect()
  const params = { turnId: 'parent-turn', threadId: 'parent', itemId: 'request-item' }
  socket.receive({ id: 'question', method: 'item/tool/requestUserInput', params: {
    ...params, isBlocking: true, questions: [{ id: 'answer', header: 'Question', question: 'Continue?',
      isOther: false, isSecret: false, options: null }],
  } })
  socket.receive({ id: 'approval', method: 'item/commandExecution/requestApproval',
    params: { ...params, command: 'pwd' } })
  const question = app.requests.get('question')
  const approval = app.requests.get('approval')
  expect(question?.method).toBe('item/tool/requestUserInput')
  expect(approval?.method).toBe('item/commandExecution/requestApproval')
  const opening = app.select('alpha')
  socket.reply('thread/resume', resumed(child))
  await opening
  expect(app.activeId).toBe('alpha')
  if (question?.method === 'item/tool/requestUserInput') {
    app.answer(question, new Map([['answer', { text: 'Continue the parent turn' }]]))
  }
  if (approval?.method === 'item/commandExecution/requestApproval') app.decide(approval, 'decline')
  expect(socket.sent.slice(-2)).toEqual([
    { id: 'question', result: { answers: { answer: { answers: ['user_note: Continue the parent turn'] } } } },
    { id: 'approval', result: { decision: 'decline' } },
  ])
  socket.disconnect()
})

test('loads descendants of an independent menu target and retires results when another row opens', async () => {
  const { app, connect, lists } = fixture()
  await app.select('parent')
  const socket = await connect()
  app.threadLists.merge(thread('other-row') as Thread, app.threadLists.begin())
  app.threadLists.merge(thread('third-row') as Thread, app.threadLists.begin())
  app.openSubagents('other-row')
  const old = lists(socket)[0]
  expect(old.params).toMatchObject({ ancestorThreadId: 'other-row' })
  expect(app.activeId).toBe('parent')
  app.openSubagents('third-row')
  const next = lists(socket)[1]
  expect(next.params).toMatchObject({ ancestorThreadId: 'third-row' })
  socket.receive({ id: old.id, result: turnPage([thread('stale')], 'retired-cursor') })
  socket.receive({ id: next.id, result: turnPage([thread('correct')]) })
  await vi.waitFor(() => expect(app.subagentRows?.map(row => row.id)).toEqual(['correct']))
  expect(app.threads.has('stale')).toBe(false)
  expect(lists(socket)).toHaveLength(2)
  expect(app.activeId).toBe('parent')
  app.closeSubagents()
  expect(app.subagents.open).toBe(false)
  socket.disconnect()
})

test('reads indexed menu ancestry without selection and retires stale metadata', async () => {
  const { app, connect, lists } = fixture()
  await app.select('parent')
  const socket = await connect()
  const row = (id: string) => app.threadLists.mergeRow({ id, name: id, cwd: '/work', createdAt: 1, updatedAt: 1 }, app.threadLists.begin())
  row('indexed')
  app.openSubagents('indexed')
  socket.reply('thread/list', turnPage())
  socket.reply('thread/read', { thread: thread('indexed', { parentThreadId: 'other-parent', forkedFromId: 'source' }) })
  await vi.waitFor(() => expect(app.subagents.status).toBe('ready'))
  expect(app.parentOf('indexed')).toBe('other-parent')
  expect(app.threads.get('indexed')?.forkedFromId).toBe('source')
  expect(app.activeId).toBe('parent')
  expect(socket.sent.some(frame => frame.method === 'thread/readState/update')).toBe(false)
  expect(socket.sent.filter(frame => frame.method === 'thread/resume')).toHaveLength(1)

  row('stale-indexed')
  app.openSubagents('stale-indexed')
  const oldList = lists(socket).at(-1)!
  const oldRead = socket.sent.filter(frame => frame.method === 'thread/read').at(-1)!
  app.openSubagents('parent')
  socket.receive({ id: oldRead.id, result: { thread: thread('stale-indexed', { forkedFromId: 'stale-source' }) } })
  socket.receive({ id: oldList.id, result: turnPage([thread('stale-child')]) })
  socket.reply('thread/list', turnPage())
  await vi.waitFor(() => expect(app.subagents.status).toBe('ready'))
  expect(app.threads.has('stale-indexed')).toBe(false)
  expect(app.threads.has('stale-child')).toBe(false)

  row('retry-indexed')
  app.openSubagents('retry-indexed')
  socket.reply('thread/list', turnPage())
  const failedRead = socket.sent.filter(frame => frame.method === 'thread/read').at(-1)!
  socket.receive({ id: failedRead.id, error: { code: -32603, message: 'Fixture failure' } })
  await vi.waitFor(() => expect(app.subagents.status).toBe('error'))
  const retry = app.loadSubagents()
  socket.reply('thread/list', turnPage())
  socket.reply('thread/read', { thread: thread('retry-indexed') })
  await retry
  expect(app.subagents.status).toBe('ready')
  expect(app.subagentRows).toEqual([])
  socket.disconnect()
})
