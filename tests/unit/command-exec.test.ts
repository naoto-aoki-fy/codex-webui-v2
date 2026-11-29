import { expect, test, vi } from 'vitest'
import { crc32 } from 'node:zlib'
import { CodexClient } from '../../src/codex/client.ts'
import { SqliteSidebar } from '../../src/codex/sqlite-thread-list.ts'
import { RpcTimeout } from '../../src/rpc/client.ts'
import { WorkspaceFilesystem, transferLimit } from '../../src/workspace/filesystem.ts'
import { MockTransport } from './mock-transport.ts'

async function fixture() {
  const transport = new MockTransport()
  const notification = vi.fn()
  const client = new CodexClient(transport, { notification, request() {}, warning() {}, disconnected() {} })
  const initialized = client.connect(() => {})
  await vi.waitFor(() => expect(transport.sent[0]?.method).toBe('initialize'))
  transport.reply('initialize', { userAgent: 'fixture' })
  await initialized
  const last = (method: string) => transport.sent.findLast(frame => frame.method === method)!
  const id = () => (last('command/exec').params as { processId: string }).processId
  const output = (stream: string, bytes: string | Uint8Array, options: { processId?: string; capped?: boolean } = {}) =>
    transport.receive({ method: 'command/exec/outputDelta', params: { processId: options.processId ?? id(),
      stream, deltaBase64: Buffer.from(bytes).toString('base64'), capReached: !!options.capped } })
  const done = (exitCode = 0) => transport.reply('command/exec', { exitCode, stdout: '', stderr: '' })
  return { client, transport, output, done, last, id, notification }
}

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

test('shares 16 command slots with SQLite lists and reuses a slot after completion', async () => {
  const { client, transport, output, done } = await fixture()
  const sidebar = new SqliteSidebar(client, '/codex', '')
  const limits = { timeoutMs: 5000, stdoutLimit: 8, stderrLimit: 8 }
  const run = () => client.commands.run(['helper'], limits)
  const pending = Promise.all(Array.from({ length: 15 }, run))
  const sqlite = sidebar.pinned()
  const frames = () => transport.sent.filter(frame => frame.method === 'command/exec')

  expect(frames()).toHaveLength(16)
  const sent = transport.sent.length
  await expect(run()).rejects.toThrow('Wait for another workspace operation to finish.')
  await expect(sidebar.pinned()).rejects.toThrow('Wait for another workspace operation to finish.')
  expect(transport.sent).toHaveLength(sent)

  output('stdout', JSON.stringify({ available: true }))
  done()
  await expect(sqlite).resolves.toBe(true)
  const next = run()
  expect(frames()).toHaveLength(17)
  done()
  await expect(next).resolves.toBe(0)

  for (const { id } of frames().slice(0, 15)) {
    transport.receive({ id, result: { exitCode: 0, stdout: '', stderr: '' } })
  }
  await expect(pending).resolves.toEqual(Array(15).fill(0))
})

test('accepts a SQLite sidebar response just before 60 seconds while other RPCs time out at 30 seconds', async () => {
  const { client, output, done, last } = await fixture()
  const sidebar = new SqliteSidebar(client, '/codex', '')
  vi.useFakeTimers()
  try {
    const listed = expect(sidebar.pinned()).resolves.toBe(true)
    const other = expect(client.listLoadedThreads(null)).rejects.toBeInstanceOf(RpcTimeout)
    expect(last('command/exec').params).toMatchObject({ timeoutMs: 60_000 })
    expect(last('command/exec').params).not.toHaveProperty('responseTimeoutMs')

    await vi.advanceTimersByTimeAsync(30_000)
    await other
    await vi.advanceTimersByTimeAsync(29_999)
    output('stdout', JSON.stringify({ available: true }))
    done()
    await listed
  } finally { vi.useRealTimers() }
})

test('times out SQLite sidebar retrieval at 60 seconds without a final response', async () => {
  const { client, output, last, id, transport } = await fixture()
  const sidebar = new SqliteSidebar(client, '/codex', '')
  vi.useFakeTimers()
  try {
    const listed = expect(sidebar.pinned()).rejects.toThrow('The SQLite list command could not finish.')
    await vi.advanceTimersByTimeAsync(59_999)
    output('stdout', JSON.stringify({ available: true }))
    expect(last('command/exec/terminate')).toBeUndefined()

    await vi.advanceTimersByTimeAsync(1)
    expect(last('command/exec/terminate')?.params).toEqual({ processId: id() })
    await listed
    transport.reply('command/exec/terminate', {})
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
