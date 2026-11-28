import { expect, test, vi } from 'vitest'
import { RpcClient, RpcProtocolError, RpcRemoteError, RpcTimeout } from '../../src/rpc/client.ts'
import { MockTransport } from './mock-transport.ts'

async function setup() {
  const transport = new MockTransport()
  const events = { notification: vi.fn(), request: vi.fn(), disconnected: vi.fn(), protocolError: vi.fn() }
  const rpc = new RpcClient(transport, events, 10)
  await rpc.connect()
  return { transport, events, rpc }
}

test('correlates out-of-order replies, notifications and server requests independently', async () => {
  const { rpc, transport, events } = await setup()
  const one = rpc.call('one', {})
  const two = rpc.call('two', {})
  const firstId = transport.sent[0].id
  transport.receive({ id: firstId, method: 'server/action', params: { action: 'test' } })
  expect(events.request).toHaveBeenCalledWith({ id: firstId, method: 'server/action', params: { action: 'test' } })
  rpc.respond(firstId!, { decision: 'decline' })
  expect(transport.sent.at(-1)).toEqual({ id: firstId, result: { decision: 'decline' } })
  transport.receive({ method: 'progress', params: { delta: 'text' } })
  expect(events.notification).toHaveBeenCalledWith({ method: 'progress', params: { delta: 'text' } })
  transport.reply('two', 2)
  transport.reply('one', 1)
  await expect(Promise.all([one, two])).resolves.toEqual([1, 2])
})

test('rejects native errors and releases requests on timeout and disconnect', async () => {
  vi.useFakeTimers()
  try {
    const { rpc, transport, events } = await setup()
    const bad = expect(rpc.call('bad', {})).rejects.toBeInstanceOf(RpcRemoteError)
    transport.receive({ id: 1, error: { code: -32602, message: 'Invalid params' } })
    await bad
    const timedOut = expect(rpc.call('timed', {})).rejects.toBeInstanceOf(RpcTimeout)
    await vi.advanceTimersByTimeAsync(11)
    await timedOut
    transport.reply('timed', { tooLate: true })
    const pending = expect(rpc.call('pending', {})).rejects.toThrow('Fixture disconnected')
    transport.disconnect()
    await pending
    transport.receive({ method: 'progress', params: {} })
    expect(events.notification).not.toHaveBeenCalled()
    expect(events.disconnected).toHaveBeenCalledTimes(1)
    await expect(rpc.call('after', {})).rejects.toThrow('closed')
    expect(transport.sent.map(frame => frame.method)).toEqual(['bad', 'timed', 'pending'])
  } finally {
    vi.useRealTimers()
  }
})

test('isolates malformed frames without mistaking server requests for client responses', async () => {
  const { rpc, transport, events } = await setup()
  const pending = rpc.call('read', {})
  const rejection = expect(pending).rejects.toBeInstanceOf(RpcProtocolError)
  transport.raw('{')
  transport.receive({ method: 'approval', id: null })
  transport.receive({ method: 'approval', id: 1, result: {} })
  transport.receive({ id: '1', result: 'wrong ID type' })
  expect(events.request).not.toHaveBeenCalled()
  expect(events.notification).not.toHaveBeenCalled()
  transport.receive({ id: 1, result: {}, error: { message: 'private value' } })
  await rejection
  expect(events.protocolError).toHaveBeenCalledTimes(4)
  expect(events.protocolError.mock.calls.every(([error]) => !error.message.includes('private value'))).toBe(true)
  const next = rpc.call('next', {})
  transport.receive({ id: 1, result: {} })
  transport.reply('next', null)
  await expect(next).resolves.toBeNull()
})
