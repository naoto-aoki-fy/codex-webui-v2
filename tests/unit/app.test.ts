import { expect, test } from 'vitest'
import { AppState } from '../../src/state/app.ts'
import { MockTransport } from './mock-transport.ts'

const tick = () => Promise.resolve()
const thread = (id: string) => ({ id, name: id, status: { type: 'idle' }, canAcceptDirectInput: true })
const resume = (id: string) => ({
  thread: thread(id), initialTurnsPage: { data: [], nextCursor: null },
})

test('reconnect restores selection and draft, and drops stale responses and approvals', async () => {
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
    await connecting
    return socket
  }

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
    'initialize', 'initialized', 'thread/list', 'thread/resume',
  ])
})
