import { expect, test, vi } from 'vitest'
import { crc32 } from 'node:zlib'
import { CodexClient } from '../../src/codex/client.ts'
import { SqliteSidebar } from '../../src/codex/sqlite-thread-list.ts'
import { RpcTimeout } from '../../src/rpc/client.ts'
import { WorkspaceFilesystem, transferLimit } from '../../src/workspace/filesystem.ts'
import { MockTransport } from './mock-transport.ts'
import { diagnosticsText } from '../../src/ui/connection-diagnostics.ts'

async function fixture(userAgent = 'fixture') {
  const transport = new MockTransport()
  const notification = vi.fn()
  const client = new CodexClient(transport, { notification, request() {}, warning() {}, disconnected() {} })
  const initialized = client.connect(() => {})
  await vi.waitFor(() => expect(transport.sent[0]?.method).toBe('initialize'))
  transport.reply('initialize', { userAgent, codexHome: '/home-secret', account: 'account-secret' })
  await initialized
  const last = (method: string) => transport.sent.findLast(frame => frame.method === method)!
  const id = () => (last('command/exec').params as { processId: string }).processId
  const output = (stream: string, bytes: string | Uint8Array, options: { processId?: string; capped?: boolean } = {}) =>
    transport.receive({ method: 'command/exec/outputDelta', params: { processId: options.processId ?? id(),
      stream, deltaBase64: Buffer.from(bytes).toString('base64'), capReached: !!options.capped } })
  const done = (exitCode = 0) => transport.reply('command/exec', { exitCode, stdout: '', stderr: '' })
  return { client, transport, output, done, last, id, notification }
}

test.each([
  { sqlite: null, zstd: false, expected: ['SQLite version used by Python: Unavailable', 'Server zstd CLI for history: Unavailable'] },
  { sqlite: '3.40.1\npath-secret', zstd: '/program-secret', expected: [] },
])('preserves file capabilities after partial probe results and copies only verified fields', async ({ sqlite, zstd, expected }) => {
  const { client, transport, last, output, done } = await fixture('originator-secret/0.171.0-build-secret (agent-secret)')
  const fs = new WorkspaceFilesystem(client.commands)
  const pending = fs.check()
  expect(fs.check()).toBe(pending)
  output('stdout', JSON.stringify({
    version: [3, 11, 8], platform: 'linux', read: true, upload: true,
    sqlite, zstd, host: 'wss://url-secret.example', id: 'process-id-secret',
  }))
  output('stderr', 'error-body-secret')
  await vi.waitFor(() => expect(last('command/exec/write')?.params).toMatchObject({ deltaBase64: 'AP8=' }))
  transport.reply('command/exec/write', {})
  await vi.waitFor(() => expect(last('command/exec/write')?.params).toMatchObject({ closeStdin: true }))
  transport.reply('command/exec/write', {})
  done()
  await expect(pending).resolves.toMatchObject({ read: true, upload: true })
  expect(fs.check()).toBe(pending)
  expect(transport.sent.filter(frame => frame.method === 'command/exec')).toHaveLength(1)
  const text = diagnosticsText({
    status: 'connected', socket: { scheme: 'wss', protocol: 'codex-json' }, responseTime: 12.6,
    appServerVersion: client.appServerVersion, runtime: fs.capabilities?.runtime,
  })
  expect(text.split('\n')).toEqual([
    'Connection status: Connected', 'WebSocket scheme: wss', 'Communication method: codex-json',
    'Latest RPC response time: 13 ms', 'App Server version: 0.171.0', 'Python version: 3.11.8', ...expected,
  ])
  expect(text).not.toContain('secret')
})

test('an invalid native result leaves the last valid RPC response time intact', async () => {
  const { client, transport } = await fixture()
  const before = client.latestResponseTime
  expect(before).toBeDefined()
  const list = expect(client.listLoadedThreads(null)).rejects.toThrow('Invalid thread/loaded/list response')
  transport.reply('thread/loaded/list', { data: 'invalid' })
  await list
  expect(client.latestResponseTime).toBe(before)
})

test('routes early binary streams in order and finishes only on the command response', async () => {
  const { client, output, done, last, notification } = await fixture()
  const chunks: Array<[string, number[]]> = []
  const command = client.commands.run(['python3', '-I', '-c', 'fixed'], {
    timeoutMs: 500, stdoutLimit: 4, stderrLimit: 4, cwd: '/work',
    output: (stream, bytes) => chunks.push([stream, [...bytes]]),
  })
  expect(last('command/exec').params).toEqual({
    command: ['python3', '-I', '-c', 'fixed'], cwd: '/work', timeoutMs: 500, outputBytesCap: 5,
    processId: 'webui-command-1', streamStdoutStderr: true, streamStdin: false,
  })
  output('stdout', Uint8Array.of(0, 255))
  output('stderr', Uint8Array.of(128))
  output('stdout', Uint8Array.of(12), { processId: 'other' })
  output('stdout', Uint8Array.of(1, 2))
  done()
  await expect(command).resolves.toBe(0)
  expect(chunks).toEqual([['stdout', [0, 255]], ['stderr', [128]], ['stdout', [1, 2]]])
  expect(notification).not.toHaveBeenCalled()
})

test('sends more than 16 commands concurrently and routes each response independently', async () => {
  const { client, transport, output } = await fixture()
  const sidebar = new SqliteSidebar(client, '/codex', '')
  const limits = { timeoutMs: 5000, stdoutLimit: 8, stderrLimit: 8 }
  const commands = Array.from({ length: 16 }, () => client.commands.run(['helper'], limits))
  const lists = [sidebar.pinned(), sidebar.pinned()]
  const pending = Promise.all([...commands, ...lists])
  const frames = transport.sent.filter(frame => frame.method === 'command/exec')
  const processIds = frames.map(frame => (frame.params as { processId: string }).processId)
  expect(frames).toHaveLength(18)
  expect(new Set(processIds).size).toBe(18)

  for (let index = frames.length - 1; index >= 0; index--) {
    if (index >= commands.length) {
      output('stdout', JSON.stringify({ available: index === commands.length }), { processId: processIds[index] })
    }
    transport.receive({ id: frames[index].id, result: { exitCode: index < commands.length ? index : 0, stdout: '', stderr: '' } })
  }
  await expect(pending).resolves.toEqual([...commands.map((_, index) => index), true, false])
})

test('accepts a SQLite sidebar response after 60 seconds while other RPCs time out at 30 seconds', async () => {
  const { client, output, done, last } = await fixture()
  const sidebar = new SqliteSidebar(client, '/codex', '')
  vi.useFakeTimers()
  try {
    const listed = expect(sidebar.pinned()).resolves.toBe(true)
    expect(last('command/exec').params).toMatchObject({ disableTimeout: true, outputBytesCap: 512 * 1024 + 1 })
    expect(last('command/exec').params).not.toHaveProperty('timeoutMs')
    expect(vi.getTimerCount()).toBe(0)

    const rejected = vi.fn()
    const other = client.listLoadedThreads(null).catch(rejected)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(rejected).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await other
    expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.any(RpcTimeout))
    await vi.advanceTimersByTimeAsync(31_001)
    expect(last('command/exec/terminate')).toBeUndefined()
    output('stdout', JSON.stringify({ available: true }))
    done()
    await listed
  } finally { vi.useRealTimers() }
})

test('stops a pending SQLite listing on disconnect and ignores its late response', async () => {
  const { client, output, done, last, transport } = await fixture()
  const sidebar = new SqliteSidebar(client, '/codex', '')
  vi.useFakeTimers()
  try {
    const settled = vi.fn()
    const listed = expect(sidebar.pinned().finally(settled)).rejects.toThrow('The SQLite list command could not finish.')
    await vi.advanceTimersByTimeAsync(65_000)
    expect(settled).not.toHaveBeenCalled()
    output('stdout', JSON.stringify({ available: true }))
    transport.disconnect()
    done()
    await listed
    expect(last('command/exec/terminate')).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

test('waits for readiness, sends acknowledged binary chunks, and closes stdin', async () => {
  const { client, output, done, last, transport, id } = await fixture()
  const command = client.commands.run(['helper'], {
    timeoutMs: 4000, stdoutLimit: 10, stderrLimit: 10, input: async write => {
      await write(Uint8Array.of(0, 255))
      await write(Uint8Array.of(128))
    },
  })
  expect(last('command/exec/write')).toBeUndefined()
  output('stderr', 'note')
  expect(last('command/exec/write')).toBeUndefined()
  output('stdout', 'R')
  await vi.waitFor(() => expect(last('command/exec/write')?.params).toEqual({ processId: id(), deltaBase64: 'AP8=' }))
  transport.reply('command/exec/write', {})
  await vi.waitFor(() => expect(last('command/exec/write')?.params).toEqual({ processId: id(), deltaBase64: 'gA==' }))
  transport.reply('command/exec/write', {})
  await vi.waitFor(() => expect(last('command/exec/write')?.params).toEqual({ processId: id(), closeStdin: true }))
  transport.reply('command/exec/write', {})
  const settled = vi.fn()
  void command.then(settled)
  await Promise.resolve()
  expect(settled).not.toHaveBeenCalled()
  done()
  await expect(command).resolves.toBe(0)
})

test('rejects native truncation, client-side overflow, and invalid binary output', async () => {
  const { client, output, last, transport, id } = await fixture()
  for (const reason of ['capped', 'overflow', 'encoding']) {
    const command = client.commands.run(['helper'], { timeoutMs: 100, stdoutLimit: 2, stderrLimit: 2 })
    const processId = id()
    if (reason === 'encoding') {
      transport.receive({ method: 'command/exec/outputDelta',
        params: { processId, stream: 'stdout', capReached: false, deltaBase64: '!!!!' } })
    } else output('stdout', 'abc', { capped: reason === 'capped' })
    await expect(command).rejects.toThrow()
    expect(last('command/exec/terminate').params).toEqual({ processId })
    transport.reply('command/exec/terminate', {})
  }
})

test('cancels, times out, retires stale commands and isolates replacement connections', async () => {
  const { client, transport, last, output, id } = await fixture()
  const controller = new AbortController()
  const limits = { timeoutMs: 200, stdoutLimit: 8, stderrLimit: 8 }
  const cancelled = client.commands.run(['helper'], { ...limits, signal: controller.signal })
  controller.abort(new Error('Cancelled'))
  await expect(cancelled).rejects.toThrow('Cancelled')
  expect(last('command/exec/terminate').params).toEqual({ processId: id() })
  transport.reply('command/exec/terminate', {})
  vi.useFakeTimers()
  try {
    const timed = client.commands.run(['helper'], limits)
    const check = expect(timed).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(1201)
    await check
    transport.reply('command/exec/terminate', {})
  } finally { vi.useRealTimers() }
  const abandoned = client.commands.run(['helper'], { ...limits })
  const retiredId = id()
  transport.disconnect()
  await expect(abandoned).rejects.toThrow('Fixture disconnected')
  await expect(client.commands.run(['helper'], limits)).rejects.toThrow('Fixture disconnected')
  const next = await fixture()
  const received = vi.fn()
  const replacement = next.client.commands.run(['helper'], { ...limits, output: received })
  output('stdout', 'stale', { processId: retiredId })
  next.output('stdout', 'fresh')
  next.done()
  await expect(replacement).resolves.toBe(0)
  expect(received).toHaveBeenCalledExactlyOnceWith('stdout', new TextEncoder().encode('fresh'))
})

test('probes once per connection and validates byte counts and CRC before returning file bytes', async () => {
  const { client, output, transport, done, last } = await fixture()
  const fs = new WorkspaceFilesystem(client.commands)
  const first = fs.check()
  expect(fs.check()).toBe(first)
  output('stdout', JSON.stringify({ version: [3, 9, 25], platform: 'linux', read: true, upload: true }))
  await vi.waitFor(() => expect(last('command/exec/write')?.params).toMatchObject({ deltaBase64: 'AP8=' }))
  transport.reply('command/exec/write', {})
  await vi.waitFor(() => expect(last('command/exec/write')?.params).toMatchObject({ closeStdin: true }))
  transport.reply('command/exec/write', {})
  done()
  expect(await first).toMatchObject({ read: true, upload: true })
  await expect(fs.read('/work/../../file', 0, 1)).rejects.toThrow('normalized')
  await expect(fs.read('/work/file', 0, transferLimit + 1)).rejects.toThrow('supported read range')
  const bytes = Uint8Array.of(255, 0, 128)
  for (const valid of [true, false]) {
    const read = fs.read('/work/archive', 1, 3)
    const check = valid ? expect(read).resolves.toMatchObject({ bytes, eof: false })
      : expect(read).rejects.toThrow('transfer receipt')
    await Promise.resolve()
    output('stdout', bytes)
    output('stderr', JSON.stringify({ kind: 'file', size: 6, modifiedMs: 0, count: 3,
      crc32: crc32(bytes) + (valid ? 0 : 1), eof: false }))
    done()
    await check
  }
  const refresh = fs.check(true)
  transport.receive({ id: last('command/exec').id, error: { code: -32601, message: 'missing' } })
  expect(await refresh).toMatchObject({ read: false, upload: false })
})
