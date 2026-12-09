import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import bindingUrl from 'vendor-script:zstd-binding'
import { TransportError, WebSocketOpenError, WebSocketTransport } from '../../src/transport/websocket.ts'
import { createZstdStreams } from '../../src/transport/zstd.ts'

class Socket {
  static OPEN = 1
  static instances: Socket[] = []
  protocol = ''
  readyState = 0
  onopen?: (() => void) | null
  onerror?: (() => void) | null
  onmessage?: ((message: { data: unknown }) => void) | null
  onclose?: ((event: { code: number }) => void) | null
  send = vi.fn()
  close = vi.fn()

  constructor(readonly url: string, readonly protocols?: string[]) {
    Socket.instances.push(this)
  }

  open(protocol: string) {
    this.protocol = protocol
    this.readyState = Socket.OPEN
    this.onopen?.()
  }
}

function connect(timeout?: number) {
  vi.stubGlobal('WebSocket', Socket)
  const transport = new WebSocketTransport('ws://fixture.example', timeout)
  const events = { message: vi.fn(), disconnected: vi.fn() }
  const ready = transport.connect(events)
  return { transport, events, ready, socket: Socket.instances.at(-1)! }
}

const fetchAsset = globalThis.fetch
const bindingBytes = await readFile(new URL('./lib/zstd-codec-binding-wasm.js', import.meta.resolve('zstd-codec')))
const bindingFixture = `data:text/javascript;base64,${bindingBytes.toString('base64')}`

beforeEach(() => {
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    expect(url).toBe(bindingUrl)
    return fetchAsset(bindingFixture, options)
  })
})

afterEach(() => {
  Socket.instances = []
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('flushes UTF-8 messages with shared history and resets the stream on reconnect', async () => {
  const peer = await createZstdStreams()
  const { transport, events, ready, socket } = connect()
  const first = JSON.stringify({ text: '圧縮接続を確認しています。'.repeat(200) })
  const second = JSON.stringify({ text: '圧縮接続を確認しています。'.repeat(200), next: true })
  try {
    socket.open('codex-zstd-stream-v1')
    await ready
    transport.send(first)
    transport.send(second)
    const [encodedFirst, encodedSecond] = socket.send.mock.calls.map(([data]) => data)
    expect(encodedFirst[5]).toBe(0x48)
    expect(encodedSecond.length).toBeLessThan(encodedFirst.length)
    expect(peer.decode(encodedFirst.buffer)).toBe(first)
    expect(peer.decode(encodedSecond.buffer)).toBe(second)
    socket.onmessage?.({ data: peer.encode(first).buffer })
    socket.onmessage?.({ data: peer.encode(second).buffer })
    expect(events.message.mock.calls).toEqual([[first], [second]])

    transport.close()
    const reconnected = transport.connect(events)
    const freshSocket = Socket.instances.at(-1)!
    freshSocket.open('codex-zstd-stream-v1')
    await reconnected
    transport.send(first)
    expect(freshSocket.send).toHaveBeenCalledExactlyOnceWith(encodedFirst)
  } finally {
    transport.close()
    peer.close()
  }
})

test('flushes a multi-block message containing UTF-8 split across input blocks', async () => {
  const codec = await createZstdStreams()
  try {
    const raw = JSON.stringify({ text: 'a'.repeat(128 * 1024 - 10) + '日本語'.repeat(30_000) })
    expect(codec.decode(codec.encode(raw).buffer)).toBe(raw)
  } finally {
    codec.close()
  }
})

test.each(['corruption', 'truncation', 'overflow', 'invalid UTF-8', 'text frame'])(
  'retires a compressed connection on %s without falling back', async failure => {
    const { transport, events, ready, socket } = connect()
    socket.open('codex-zstd-stream-v1')
    await ready
    transport.send('{"id":1,"method":"initialize"}')
    // An open zstd frame with a 1 MiB window, followed by invalid or RLE blocks.
    const frame = [0x28, 0xb5, 0x2f, 0xfd, 0, 0x50]
    let data: string | ArrayBuffer
    switch (failure) {
      case 'corruption': data = Uint8Array.of(...frame, 12, 0, 0, 0xff).buffer; break
      case 'truncation': data = Uint8Array.of(...frame, 8, 0, 0).buffer; break
      case 'invalid UTF-8': data = Uint8Array.of(...frame, 8, 0, 0, 0xff).buffer; break
      case 'overflow': {
        const bytes = new Uint8Array(frame.length + 513 * 4)
        bytes.set(frame)
        for (let offset = frame.length; offset < bytes.length; offset += 4) {
          bytes.set([2, 0, 16, 65], offset) // 128 KiB of A
        }
        data = bytes.buffer
        break
      }
      default: data = '{}'
    }
    socket.onmessage?.({ data })
    expect(events.message).not.toHaveBeenCalled()
    expect(events.disconnected).toHaveBeenCalledTimes(1)
    expect(socket.close).toHaveBeenCalledTimes(1)
    expect(Socket.instances).toEqual([socket])
  },
)

test('retires a compressed socket that sends before RPC initialization can start', async () => {
  const { events, ready, socket } = connect()
  socket.open('codex-zstd-stream-v1')
  socket.onmessage?.({ data: new ArrayBuffer(1) })
  await expect(ready).rejects.toThrow('before compression was ready')
  expect(events.message).not.toHaveBeenCalled()
  expect(events.disconnected).toHaveBeenCalledTimes(1)
  expect(socket.close).toHaveBeenCalledTimes(1)
  expect(Socket.instances).toEqual([socket])
})

test('a failed upgrade allows one protocol-free attempt within the original timeout', async () => {
  vi.useFakeTimers()
  const { events, ready, socket } = connect(100)
  expect(socket.protocols).toEqual(['codex-json', 'codex-zstd-stream-v1'])
  const timedOut = expect(ready).rejects.toMatchObject({ reason: 'timeout' })
  await vi.advanceTimersByTimeAsync(90)
  socket.onerror?.()
  const fallback = Socket.instances.at(-1)!
  expect(fallback.protocols).toBeUndefined()
  expect(events.disconnected).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(10)
  await timedOut
  expect(events.disconnected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'timeout' }))
  expect(events.disconnected.mock.calls[0][0]).toBeInstanceOf(WebSocketOpenError)
  expect(Socket.instances).toEqual([socket, fallback])
})

test('reports a WebSocket opening failure only after both upgrades fail', async () => {
  const { events, ready, socket } = connect()
  socket.onerror?.()
  expect(events.disconnected).not.toHaveBeenCalled()
  const fallback = Socket.instances.at(-1)!
  expect(fallback.protocols).toBeUndefined()
  fallback.onclose?.({ code: 1006 })
  await expect(ready).rejects.toBeInstanceOf(WebSocketOpenError)
  expect(events.disconnected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'failed' }))
})

test('a successful protocol-free upgrade produces no opening failure', async () => {
  const { transport, events, ready, socket } = connect()
  socket.onerror?.()
  const fallback = Socket.instances.at(-1)!
  fallback.open('')
  await ready
  expect(transport.socketInfo).toEqual({ scheme: 'ws', protocol: '' })
  expect(events.disconnected).not.toHaveBeenCalled()
  fallback.onclose?.({ code: 1001 })
  const error = events.disconnected.mock.calls[0][0]
  expect(error).toBeInstanceOf(TransportError)
  expect(error).not.toBeInstanceOf(WebSocketOpenError)
})

test('plain connections close on a binary frame without falling back', async () => {
  const { events, ready, socket } = connect()
  socket.open('codex-json')
  await ready
  socket.onmessage?.({ data: new ArrayBuffer(0) })
  expect(events.message).not.toHaveBeenCalled()
  expect(events.disconnected).toHaveBeenCalledTimes(1)
  expect(Socket.instances).toEqual([socket])
})
