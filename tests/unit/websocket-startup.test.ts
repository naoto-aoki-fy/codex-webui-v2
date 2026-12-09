import { afterEach, expect, test, vi } from 'vitest'
import { testWebSocket, WebSocketOpenError, WebSocketTransport } from '../../src/transport/websocket.ts'
import type { createZstdStreams } from '../../src/transport/zstd.ts'

type Streams = Awaited<ReturnType<typeof createZstdStreams>>

function installMockSocket() {
  const sockets: MockSocket[] = []
  class MockSocket {
    static OPEN = 1
    protocol = ''
    readyState = 1
    onopen!: () => Promise<void>
    onclose?: (event: { code: number }) => void
    close = vi.fn()
    send = vi.fn()

    constructor(readonly url: string, readonly protocols?: string[]) {
      sockets.push(this)
    }
  }
  vi.stubGlobal('WebSocket', MockSocket)
  return sockets
}

function mockCodecModule() {
  const loading = Promise.withResolvers<void>()
  const chunk = Promise.withResolvers<void>()
  const starting = Promise.withResolvers<void>()
  const codec = Promise.withResolvers<Streams>()
  const createStreams = vi.fn(() => {
    starting.resolve()
    return codec.promise
  })
  const load = vi.fn(async () => {
    loading.resolve()
    await chunk.promise
    return { createZstdStreams: createStreams }
  })
  vi.doMock(import('../../src/transport/zstd.ts'), load)
  return { loading: loading.promise, chunk, starting: starting.promise, codec, load, createStreams }
}

function setup(useCompression = true) {
  const sockets = installMockSocket()
  const module = mockCodecModule()
  const transport = new WebSocketTransport('ws://fixture.example/codex/ws', 100, useCompression)
  const events = { message: vi.fn(), disconnected: vi.fn() }
  const ready = transport.connect(events)
  return { sockets, transport, events, module, ready, first: sockets[0] }
}

function openCompressed(socket: ReturnType<typeof setup>['first']) {
  socket.protocol = 'codex-zstd-stream-v1'
  return socket.onopen()
}

afterEach(() => {
  vi.doUnmock('../../src/transport/zstd.ts')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('the tab test closes on a compression upgrade without loading the codec or sending data', async () => {
  const sockets = installMockSocket()
  const module = mockCodecModule()
  const tested = testWebSocket('ws://fixture.example/codex/ws', true, new AbortController().signal)
  const first = sockets[0]!
  expect(first.protocols).toEqual(['codex-json', 'codex-zstd-stream-v1'])
  await openCompressed(first)
  await expect(tested).resolves.toBe('opened')
  await vi.dynamicImportSettled()
  expect(first.close).toHaveBeenCalledTimes(1)
  expect(first.send).not.toHaveBeenCalled()
  expect(module.load).not.toHaveBeenCalled()
})

test('aborting the tab test closes the fallback socket and ignores a stale event', async () => {
  const sockets = installMockSocket()
  const controller = new AbortController()
  const tested = testWebSocket('ws://fixture.example/codex/ws', true, controller.signal)
  sockets[0]!.onclose?.({ code: 1006 })
  const fallback = sockets[1]!
  expect(fallback.protocols).toBeUndefined()
  const late = fallback.onopen
  controller.abort()
  await late()
  await expect(tested).resolves.toBe('canceled')
  expect(sockets).toHaveLength(2)
  for (const socket of sockets) {
    expect(socket.close).toHaveBeenCalledTimes(1)
    expect(socket.send).not.toHaveBeenCalled()
  }
})

test.each([false, true])('starts a text socket without importing the codec with compression preference %s', async enabled => {
  const { first, module, ready, sockets, transport } = setup(enabled)
  expect(first.protocols).toEqual(enabled ? ['codex-json', 'codex-zstd-stream-v1'] : undefined)
  first.protocol = enabled ? 'codex-json' : ''
  await first.onopen()
  await ready
  await vi.dynamicImportSettled()
  transport.send('initialize')
  expect(first.send).toHaveBeenCalledExactlyOnceWith('initialize')
  expect(module.load).not.toHaveBeenCalled()
  expect(sockets).toHaveLength(1)
  transport.close()
})

test.each(['module load', 'codec startup'])('a %s failure retries once at the same URL before any RPC', async phase => {
  vi.useFakeTimers()
  const { module, events, first, ready, sockets, transport } = setup()
  const opening = openCompressed(first)
  await module.loading
  expect(transport.socketInfo).toBeUndefined()
  expect(() => transport.send('initialize')).toThrow('disconnected')
  if (phase === 'module load') {
    module.chunk.reject(new Error('Chunk fetch failed'))
  } else {
    module.chunk.resolve()
    await module.starting
    module.codec.reject(new Error('CSP denied dynamic evaluation'))
  }
  await opening
  expect(first.close).toHaveBeenCalledTimes(1)
  expect(first.send).not.toHaveBeenCalled()
  const fallback = sockets[1]
  expect(fallback.url).toBe(first.url)
  expect(fallback.protocols).toBeUndefined()
  await fallback.onopen()
  await ready
  expect(transport.socketInfo).toEqual({ scheme: 'ws', protocol: '' })
  transport.send('initialize')
  expect(fallback.send).toHaveBeenCalledExactlyOnceWith('initialize')
  expect(sockets).toHaveLength(2)
  expect(events.disconnected).not.toHaveBeenCalled()
  transport.close()
  expect(transport.socketInfo).toBeUndefined()
})

test.each(['module load', 'codec startup'])('a %s failure shares the original deadline with the retry', async phase => {
  vi.useFakeTimers()
  const { module, events, first, ready, sockets } = setup()
  const rejected = expect(ready).rejects.toThrow('timed out')
  const opening = openCompressed(first)
  await module.loading
  if (phase === 'codec startup') {
    module.chunk.resolve()
    await module.starting
  }
  await vi.advanceTimersByTimeAsync(90)
  const pending = phase === 'module load' ? module.chunk : module.codec
  pending.reject(new Error('Compression unavailable'))
  await opening
  expect(sockets).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(10)
  await rejected
  expect(sockets[1].close).toHaveBeenCalledTimes(1)
  expect(events.disconnected).toHaveBeenCalledTimes(1)
})

test.each(['disconnect', 'socket close', 'timeout', 'late rejection'])(
  'skips codec initialization if module loading outlives %s', async action => {
    vi.useFakeTimers()
    const { module, events, first, ready, sockets, transport } = setup()
    const opening = openCompressed(first)
    await module.loading
    if (action === 'timeout') {
      const rejected = expect(ready).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(100)
      await rejected
    } else if (action === 'socket close') {
      first.onclose?.({ code: 1001 })
      await expect(ready).rejects.toThrow('closed (1001)')
    } else {
      transport.close()
      await expect(ready).rejects.toThrow('disconnected')
    }
    if (action === 'late rejection') module.chunk.reject(new Error('Chunk fetch failed'))
    else module.chunk.resolve()
    await opening
    expect(module.createStreams).not.toHaveBeenCalled()
    expect(sockets).toEqual([first])
    expect(events.disconnected).toHaveBeenCalledTimes(1)
    expect(events.disconnected.mock.calls[0][0]).not.toBeInstanceOf(WebSocketOpenError)
  },
)

test.each(['disconnect', 'timeout', 'late rejection'])('discards codec startup after %s', async action => {
  vi.useFakeTimers()
  const { module, events, first, ready, sockets, transport } = setup()
  const opening = openCompressed(first)
  await module.loading
  module.chunk.resolve()
  await module.starting
  const rejected = expect(ready).rejects.toThrow(action === 'timeout' ? 'timed out' : 'disconnected')
  if (action === 'timeout') await vi.advanceTimersByTimeAsync(100)
  else transport.close()
  await rejected
  if (action === 'late rejection') {
    module.codec.reject(new Error('Startup failed'))
    await opening
  } else {
    const close = vi.fn()
    module.codec.resolve({ close } as Streams)
    await opening
    expect(close).toHaveBeenCalledTimes(1)
  }
  expect(sockets).toEqual([first])
  expect(events.disconnected).toHaveBeenCalledTimes(1)
})
