import { expect, test } from 'vitest'
import { CodexClient } from '../../src/codex/client.ts'
import { BackgroundTerminals } from '../../src/state/background-terminals.ts'
import { MockTransport } from './mock-transport.ts'

const listMethod = 'thread/backgroundTerminals/list'
const stopMethod = 'thread/backgroundTerminals/terminate'
const row = (processId: string) => ({ processId, command: '<b>sleep</b>', cwd: '/fixture', osPid: 22,
  cpuPercent: 0, rssKb: 1234, itemId: 'private-item' })

async function connect() {
  const transport = new MockTransport()
  const client = new CodexClient(transport, {
    notification: () => {}, request: () => {}, disconnected: () => {}, warning: () => {},
  })
  const opening = client.connect(() => {})
  await Promise.resolve()
  await Promise.resolve()
  transport.reply('initialize', { userAgent: 'fixture' })
  await opening
  return { client, transport }
}

test('terminal pages retain rows on errors, reject cursor loops, and discard retired reads', async () => {
  const { client, transport } = await connect()
  const terminals = new BackgroundTerminals('alpha', client, new Set(), () => true, () => {})
  const first = terminals.read()
  expect(transport.sent.at(-1)?.params).toEqual({ threadId: 'alpha', cursor: null, limit: 25 })
  transport.reply(listMethod, { data: [row('1')], nextCursor: 'next' })
  await first
  expect(terminals.list.value?.data[0]).not.toHaveProperty('itemId')
  const bad = terminals.read(true)
  transport.receive({ id: transport.sent.at(-1)?.id, error: { code: -32603, message: 'fixture' } })
  await bad
  expect(terminals.list.value?.data.map(entry => entry.processId)).toEqual(['1'])
  const repeated = terminals.read(true)
  expect(transport.sent.at(-1)?.params).toEqual({ threadId: 'alpha', cursor: 'next', limit: 25 })
  transport.reply(listMethod, { data: [row('2')], nextCursor: 'next' })
  await repeated
  expect(terminals.list.state).toBe('error')
  expect(terminals.list.value).toMatchObject({ data: [{ processId: '1' }], nextCursor: null })
  expect(terminals.read(true)).toBeUndefined()
  const late = terminals.read()
  terminals.list.reset()
  transport.reply(listMethod, { data: [row('3')], nextCursor: null })
  await late
  expect(terminals.list.value).toBeUndefined()
})

test('terminal stop sends once, refreshes after a natural exit, and retires on disconnect', async () => {
  const { client, transport } = await connect()
  let current = true
  const terminals = new BackgroundTerminals('alpha', client, new Set(), () => current, () => {})
  const initial = terminals.read()
  transport.reply(listMethod, { data: [row('1')], nextCursor: null })
  await initial
  const entry = terminals.list.value!.data[0]
  const stopped = terminals.stop(entry, () => true)
  await terminals.stop(entry, () => true)
  expect(transport.sent.filter(frame => frame.method === stopMethod).map(frame => frame.params))
    .toEqual([{ threadId: 'alpha', processId: '1' }])
  transport.reply(stopMethod, { terminated: false })
  await stopped
  expect(terminals.feedback).toBe('Could not confirm termination.')
  expect(transport.sent.at(-1)?.method).toBe(listMethod)
  transport.reply(listMethod, { data: [row('2')], nextCursor: null })
  await expect.poll(() => terminals.list.state).toBe('ready')
  const disconnected = terminals.stop(terminals.list.value!.data[0], () => true)
  current = false
  transport.disconnect()
  await disconnected
  expect(terminals.feedback).toBe('Could not confirm termination.')
  expect(transport.sent.at(-1)?.method).toBe(stopMethod)
})

test('MCP ignores another thread and applies pending startup events to the exact registration', async () => {
  const { ThreadMcp } = await import('../../src/state/thread-mcp.ts')
  const { client, transport } = await connect()
  const mcp = new ThreadMcp('alpha', client, () => true, () => {}, () => {})
  mcp.visible = () => true
  const first = mcp.read()
  const entry = { name: 'test', runtimeStatus: null, authStatus: 'unsupported',
    tools: {}, resources: [], resourceTemplates: [] }
  const startup = { threadId: 'alpha', name: 'test', environmentId: 'remote',
    status: 'ready' as const, error: null, failureReason: null }
  mcp.startup({ ...startup, threadId: 'beta', environmentId: null })
  mcp.startup(startup)
  transport.reply('mcpServerStatus/list', { data: [{ ...entry, environmentId: null },
    { ...entry, environmentId: 'remote' }], nextCursor: null })
  await first
  expect(mcp.list.value?.data.map(row => row.runtimeStatus)).toEqual([null, 'connected'])
  const reading = mcp.readDetail(mcp.list.value!.data[1])
  mcp.visible = () => false
  mcp.startup({ ...startup, threadId: null })
  transport.reply('mcpServerStatus/list', { data: [{ ...entry, environmentId: 'remote' }], nextCursor: null })
  await reading
  expect(mcp.list.state).toBe('unread')
  expect(mcp.details.size).toBe(0)
  expect(transport.sent.filter(frame => frame.method === 'mcpServerStatus/list')).toHaveLength(2)
})
