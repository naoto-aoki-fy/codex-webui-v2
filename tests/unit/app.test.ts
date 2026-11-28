import { expect, test, vi } from 'vitest'
import { AppState } from '../../src/state/app.ts'
import { MockTransport } from './mock-transport.ts'

const tick = () => Promise.resolve()
const thread = (id: string) => ({ id, name: id, status: { type: 'idle' }, canAcceptDirectInput: true })
const resume = (id: string) => ({
  thread: thread(id), initialTurnsPage: { data: [], nextCursor: null },
})

function setup() {
  const sockets: MockTransport[] = []
  const app = new AppState(() => {
    const socket = new MockTransport()
    sockets.push(socket)
    return socket
  })
  async function initialize() {
    const connecting = app.connect()
    const socket = sockets.at(-1)!
    await tick()
    await tick()
    socket.reply('initialize', { userAgent: 'fixture' })
    await tick()
    await tick()
    await tick()
    socket.reply('thread/list', {
      data: [thread('a'), { ...thread('b'), canAcceptDirectInput: null }], nextCursor: null,
    })
    if (app.activeId) socket.reply('thread/resume', resume(app.activeId))
    socket.reply('thread/loaded/list', { data: [], nextCursor: null })
    await connecting
    return socket
  }
  return { app, initialize, sockets }
}

test('reconnect restores selection and draft, and drops stale responses and approvals', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const openingA = app.select('a')
  const requestA = socket.sent.at(-1)!
  expect(app.threads.has('b')).toBe(true)
  const openingB = app.select('b')
  socket.reply('thread/resume', resume('b'))
  socket.receive({ id: requestA.id, result: resume('a') })
  await Promise.all([openingA, openingB])
  expect(app.activeId).toBe('b')
  app.draft = 'Keep this prompt'
  const submitting = app.submit()
  socket.receive({
    id: 'approval',
    method: 'item/fileChange/requestApproval',
    params: { threadId: 'b', turnId: 'one', itemId: 'patch' },
  })
  const oldApproval = app.approvals.get('approval')!
  socket.disconnect()
  await submitting
  expect(app.draft).toBe('Keep this prompt')
  expect(app.approvals.size).toBe(0)

  const replacement = await initialize()
  app.decide(oldApproval, 'accept')
  socket.receive({
    method: 'item/agentMessage/delta',
    params: { threadId: 'b', turnId: 'one', itemId: 'message', delta: 'Old socket' },
  })
  expect(app.activeId).toBe('b')
  expect(app.active?.ready).toBe(true)
  expect(app.active?.turns.size).toBe(0)
  expect(app.draft).toBe('Keep this prompt')
  expect(replacement.sent.map(frame => frame.method)).toEqual([
    'initialize', 'initialized', 'thread/list', 'thread/resume', 'thread/loaded/list',
  ])
})

test('shows stored history when resume fails and makes it writable after an explicit retry', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.receive({
    id: socket.sent.at(-1)?.id,
    error: { code: -32600, message: 'Model provider mismatch' },
  })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/turns/list'))
  socket.reply('thread/turns/list', {
    data: [{ id: 'stored', status: 'completed', error: null, items: [] }],
    nextCursor: null,
  })
  await opening
  app.draft = 'A draft'
  expect(app.active?.turns.has('stored')).toBe(true)
  expect(app.error).toBe('Could not resume the thread. App Server rejected thread/resume (RPC code -32600).')
  expect(app.canSend).toBe(false)

  const retrying = app.select('a')
  socket.receive({
    method: 'item/agentMessage/delta',
    params: { threadId: 'a', turnId: 'live', itemId: 'message', delta: 'Streaming' },
  })
  socket.reply('thread/resume', {
    thread: thread('a'),
    initialTurnsPage: {
      data: [{ id: 'newer', status: 'completed', error: null, items: [] }],
      nextCursor: 'new-cursor',
    },
  })
  await retrying
  expect(app.error).toBe('')
  expect([...app.active!.turns.keys()]).toEqual(['newer', 'live'])
  expect(app.active?.cursor).toBe('new-cursor')
  const loading = app.loadOlder()
  expect(socket.sent.at(-1)?.params).toMatchObject({ cursor: 'new-cursor' })
  socket.reply('thread/turns/list', {
    data: [{ id: 'stored', status: 'completed', error: null, items: [] }], nextCursor: null,
  })
  await loading
  expect(app.active?.turns.has('stored')).toBe(true)
  expect(app.active?.ready).toBe(true)
})

test('reports an error before a turn starts without blocking the composer', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  app.draft = 'Keep this draft'
  socket.receive({
    method: 'error',
    params: { threadId: 'a', turnId: 'unstarted', willRetry: false, error: { message: 'Failed to start' } },
  })
  expect(app.error).toBe('App Server reported an execution error before the turn began.')
  expect(app.active?.turns.size).toBe(0)
  expect(app.canSend).toBe(true)
})

test('fences malformed, unsupported, mismatched and duplicate approval frames', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const params = { threadId: 'a', turnId: 'turn', itemId: 'item', command: 'fixture' }
  socket.receive({ id: 'unknown', method: 'item/permissions/requestApproval', params })
  expect(socket.sent.at(-1)).toMatchObject({ id: 'unknown', error: { code: -32601 } })
  socket.receive({
    id: 'bad', method: 'item/commandExecution/requestApproval', params: { ...params, availableDecisions: 'accept' },
  })
  expect(socket.sent.at(-1)).toMatchObject({ id: 'bad', error: { code: -32602 } })
  socket.receive({ method: 'item/completed', params: { threadId: 'a' } })
  expect(app.error).toContain('invalid notification')
  socket.receive({ method: 'future/notification' })
  expect(app.conversation('a').turns.size).toBe(0)
  const request = { id: 7, method: 'item/commandExecution/requestApproval', params }
  socket.receive(request)
  const approval = app.approvals.get(7)!
  socket.receive(request)
  expect(app.approvals.get(7)).toBe(approval)
  socket.receive({ method: 'serverRequest/resolved', params: { requestId: 7, threadId: 'b' } })
  expect(app.approvals.get(7)).toBe(approval)
  app.decide(approval, 'decline')
  socket.receive(request)
  app.decide(approval, 'decline')
  expect(socket.sent.filter(frame => frame.id === 7 && frame.result)).toEqual([{ id: 7, result: { decision: 'decline' } }])
  expect(app.approvals.size).toBe(0)
})

test('requires authoritative state and explicit review after an uncertain prompt', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  app.draft = 'Prompt'
  const submit = app.submit()
  await app.submit()
  const turn = { id: 'accepted', status: 'inProgress', items: [], error: null, itemsView: 'full' }
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn } })
  socket.reply('turn/start', { turn: {} })
  await submit
  expect(app.draft).toBe('Prompt')
  expect(app.canSend).toBe(false)
  app.confirmHistoryReview()
  expect(app.uncertainSubmission).toBe(true)
  const refresh = app.select('a')
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn } })
  socket.reply('thread/resume', {
    ...resume('a'), initialTurnsPage: { data: [{ ...turn, status: 'completed' }], nextCursor: null },
  })
  await refresh
  expect(app.canSend).toBe(false)
  expect(app.canConfirmHistoryReview).toBe(true)
  app.confirmHistoryReview()
  expect(app.canSend).toBe(true)
  expect(socket.sent.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
})

test('rejects an invalid initialize result and can reconnect cleanly', async () => {
  const { app, initialize, sockets } = setup()
  const connecting = app.connect()
  const socket = sockets.at(-1)!
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('initialize'))
  socket.reply('initialize', {})
  await connecting
  expect(socket.sent.map(frame => frame.method)).toEqual(['initialize'])
  expect(app.connection).toBe('disconnected')
  expect(app.error).toContain('initialization failed')
  await initialize()
  expect(app.connection).toBe('connected')
})

test('does not let the turn acknowledgment overwrite earlier completion notifications', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const open = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await open
  app.draft = 'Prompt'
  const submitting = app.submit()
  const turn = { id: 'turn', status: 'inProgress', error: null, items: [] }
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn } })
  socket.receive({ method: 'turn/completed', params: { threadId: 'a', turn: { ...turn, status: 'completed' } } })
  app.draft = 'Draft typed while the prompt was in flight'
  socket.reply('turn/start', { turn })
  await submitting
  expect(app.active?.turns.get('turn')?.status).toBe('completed')
  expect(app.active?.running).toBeUndefined()
  expect(app.draft).toBe('Draft typed while the prompt was in flight')
})
