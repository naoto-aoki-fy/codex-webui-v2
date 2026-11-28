import { expect, test } from 'vitest'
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
    socket.reply('thread/list', { data: [thread('a'), thread('b')], nextCursor: null })
    if (app.activeId) socket.reply('thread/resume', resume(app.activeId))
    socket.reply('thread/loaded/list', { data: [], nextCursor: null })
    await connecting
    return socket
  }
  return { app, initialize }
}

test('reconnect restores selection and draft, and drops stale responses and approvals', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const openingA = app.select('a')
  const requestA = socket.sent.at(-1)!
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
  await tick()
  await tick()
  socket.reply('thread/turns/list', {
    data: [{ id: 'stored', status: 'completed', error: null, items: [] }],
    nextCursor: null,
  })
  await opening
  app.draft = 'A draft'
  expect(app.active?.turns.has('stored')).toBe(true)
  expect(app.error).toBe('Model provider mismatch')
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
  expect(app.error).toBe('Failed to start')
  expect(app.active?.turns.size).toBe(0)
  expect(app.canSend).toBe(true)
})
