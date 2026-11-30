import { afterEach, expect, test, vi } from 'vitest'
import { WebSocketTransport } from '../../src/transport/websocket.ts'
import { createZstdStreams } from '../../src/transport/zstd.ts'

vi.mock('../../src/transport/zstd.ts', () => ({ createZstdStreams: vi.fn() }))

function installMockSocket() {
  const sockets: MockSocket[] = []
  class MockSocket {
    static OPEN = 1
    protocol = ''
    readyState = 1
    onopen?: () => void
    close = vi.fn()
    send = vi.fn()

    constructor(readonly url: string, readonly protocols?: string[]) {
      sockets.push(this)
    }
  }
  vi.stubGlobal('WebSocket', MockSocket)
  return sockets
}

function setup() {
  const sockets = installMockSocket()
  const transport = new WebSocketTransport('ws://fixture.example/codex/ws', 100)
  const events = { message: vi.fn(), disconnected: vi.fn() }
  const codec = Promise.withResolvers<Awaited<ReturnType<typeof createZstdStreams>>>()
  vi.mocked(createZstdStreams).mockReturnValueOnce(codec.promise)
  const ready = transport.connect(events)
  const first = sockets[0]
  first.protocol = 'codex-zstd-stream-v1'
  first.onopen?.()
  return { sockets, transport, events, codec, ready, first }
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('disabled compression starts a text socket without loading the codec', async () => {
  const sockets = installMockSocket()
  const transport = new WebSocketTransport('ws://fixture.example/codex/ws', 100, false)
  const ready = transport.connect({ message: vi.fn(), disconnected: vi.fn() })
  const [socket] = sockets
  expect(socket.protocols).toBeUndefined()
  socket.onopen?.()
  await ready
  transport.send('initialize')
  expect(socket.send).toHaveBeenCalledExactlyOnceWith('initialize')
  expect(createZstdStreams).not.toHaveBeenCalled()
  expect(sockets).toHaveLength(1)
  transport.close()
})

test('a codec startup failure retries once at the same URL before any RPC', async () => {
  const { codec, events, first, ready, sockets, transport } = setup()
  expect(transport.socketInfo).toBeUndefined()
  codec.reject(new Error('CSP denied dynamic evaluation'))
  await Promise.resolve()
  expect(first.close).toHaveBeenCalledTimes(1)
  expect(first.send).not.toHaveBeenCalled()
  const fallback = sockets[1]
  expect(fallback.url).toBe(first.url)
  expect(fallback.protocols).toBeUndefined()
  fallback.onopen?.()
  await ready
  expect(transport.socketInfo).toEqual({ scheme: 'ws', protocol: '' })
  transport.send('initialize')
  expect(fallback.send).toHaveBeenCalledExactlyOnceWith('initialize')
  expect(sockets).toHaveLength(2)
  expect(events.disconnected).not.toHaveBeenCalled()
  transport.close()
  expect(transport.socketInfo).toBeUndefined()
})

test('a codec startup failure shares the original deadline with the retry', async () => {
  vi.useFakeTimers()
  const { codec, events, ready, sockets } = setup()
  const rejected = expect(ready).rejects.toThrow('timed out')
  await vi.advanceTimersByTimeAsync(90)
  codec.reject(new Error('startup failure'))
  await vi.advanceTimersByTimeAsync(10)
  await rejected
  expect(sockets).toHaveLength(2)
  expect(sockets[1].close).toHaveBeenCalledTimes(1)
  expect(events.disconnected).toHaveBeenCalledTimes(1)
})

test.each(['disconnect', 'timeout', 'late rejection'])('discards codec startup after %s', async action => {
  vi.useFakeTimers()
  const { codec, events, ready, sockets, transport } = setup()
  const rejected = expect(ready).rejects.toThrow(action === 'timeout' ? 'timed out' : 'disconnected')
  if (action === 'timeout') await vi.advanceTimersByTimeAsync(100)
  else transport.close()
  await rejected
  if (action === 'late rejection') {
    codec.reject(new Error('startup failure'))
    await Promise.resolve()
  } else {
    const close = vi.fn()
    codec.resolve({ close } as Awaited<ReturnType<typeof createZstdStreams>>)
    await Promise.resolve()
    expect(close).toHaveBeenCalledTimes(1)
  }
  expect(sockets).toHaveLength(1)
  expect(events.disconnected).toHaveBeenCalledTimes(1)
})
