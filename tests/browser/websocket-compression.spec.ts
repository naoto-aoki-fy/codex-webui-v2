import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import * as zlib from 'node:zlib'
import { expect, test } from '@playwright/test'

const require = createRequire(import.meta.url)
// Use the WebSocket server already bundled with the browser test harness.
const { wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle')

const zstd = 'codex-zstd-stream-v1'
const json = 'codex-json'
const offers = `${json}, ${zstd}`
type Rpc = { id?: number; method: string; params?: { name: string } }

function streamMessage(
  stream: ReturnType<typeof zlib.createZstdCompress> | ReturnType<typeof zlib.createZstdDecompress>,
  input: Buffer | string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const collect = (chunk: Buffer) => chunks.push(chunk)
    stream.on('data', collect)
    stream.once('error', reject)
    stream.write(input)
    stream.flush(zlib.constants.ZSTD_e_flush, () => {
      stream.off('data', collect)
      stream.off('error', reject)
      resolve(Buffer.concat(chunks))
    })
  })
}

test('negotiates binary and text upgrades, falls back once on a legacy proxy, and sends each operation once', async ({ page }) => {
  test.skip(typeof zlib.createZstdCompress !== 'function', 'The independent zstd fixture uses Node 22.15 or newer.')
  const server = createServer()
  // A legacy proxy forwards the upgrade but returns no selected protocol.
  const sockets = new WebSocketServer({
    noServer: true,
    handleProtocols: (_: Set<string>, request: { url: string }) => {
      if (request.url === '/compressed') return zstd
      if (request.url === '/disabled') return json
      return false
    },
  })
  const upgrades: [string, string | undefined][] = []
  const sessions: { path: string; protocol: string; methods: string[]; types: boolean[]; window?: number }[] = []
  const failures: unknown[] = []
  server.on('upgrade', (request, socket, head) => {
    const path = request.url!
    upgrades.push([path, request.headers['sec-websocket-protocol']])
    sockets.handleUpgrade(request, socket, head, (peer: {
      on(event: 'message', handler: (data: Buffer, binary: boolean) => void): void
      on(event: 'close', handler: () => void): void
      on(event: 'error', handler: (error: Error) => void): void
      send(data: string | Buffer): void
      protocol: string
      terminate(): void
    }) => {
      const compressed = peer.protocol === zstd
      const send = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_windowLog]: 20 } })
      const receive = zlib.createZstdDecompress()
      const session: typeof sessions[number] = { path, protocol: peer.protocol, methods: [], types: [] }
      // Chrome refuses the first legacy 101 before sending an RPC.
      sessions.push(session)
      let pending = Promise.resolve()
      let closed = false
      let thread = { id: 'alpha', name: 'Alpha', cwd: '/workspace', createdAt: 1, status: { type: 'idle' } }
      peer.on('close', () => {
        closed = true
        void pending.finally(() => {
          send.destroy()
          receive.destroy()
        })
      })
      peer.on('error', error => failures.push(error))
      peer.on('message', (data: Buffer, binary: boolean) => {
        pending = pending.then(async () => {
          if (compressed && !session.methods.length) session.window = data[5]
          const frame: Rpc = JSON.parse(compressed ? (await streamMessage(receive, data)).toString() : data.toString())
          session.methods.push(frame.method)
          session.types.push(binary)
          if (frame.id === undefined || closed) return
          let result: unknown
          switch (frame.method) {
            case 'initialize': result = { userAgent: 'fixture/0.171.0' }; break
            case 'thread/list': result = { data: [thread], nextCursor: null }; break
            case 'project/list':
            case 'thread/loaded/list': result = { data: [], nextCursor: null }; break
            case 'thread/read': result = { thread }; break
            case 'thread/resume': result = { thread, initialTurnsPage: { data: [], nextCursor: null } }; break
            case 'thread/name/set': thread = { ...thread, name: frame.params!.name }; result = {}; break
          }
          const response = JSON.stringify(result === undefined
            ? { id: frame.id, error: { code: -32601, message: 'Method unavailable' } }
            : { id: frame.id, result })
          const payload = compressed ? await streamMessage(send, response) : response
          if (!closed) peer.send(payload)
        }).catch(error => { failures.push(error); peer.terminate() })
      })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture address unavailable.')
  const endpoint = `ws://127.0.0.1:${address.port}`

  try {
    await page.routeWebSocket('**/codex/ws', socket => socket.close())
    await page.goto('/')
    const expectedTypes = { compressed: zstd, disabled: json, legacy: '' }
    for (const [mode, protocol] of Object.entries(expectedTypes)) {
      await page.getByRole('button', { name: 'Connection Settings' }).click()
      await page.getByLabel('WebSocket URL').fill(`${endpoint}/${mode}`)
      await page.getByRole('button', { name: 'Save and Connect' }).click()
      await expect(page.locator('#status')).toHaveText('Connected')
      await expect(page.getByRole('button', { name: 'Alpha /workspace', exact: true })).toBeVisible()
      const session = sessions.at(-1)!
      expect(session.path).toBe('/' + mode)
      expect(session.protocol).toBe(protocol)
      expect(session.methods[0]).toBe('initialize')
      expect(session.methods.filter(method => method === 'initialize')).toHaveLength(1)
      expect(session.methods).toContain('thread/list')

      if (mode === 'compressed') {
        expect(session.window).toBe(0x48)
        await page.getByRole('button', { name: 'Alpha /workspace', exact: true }).click()
        await page.getByRole('button', { name: 'Conversation actions' }).click()
        await page.getByRole('button', { name: 'Rename', exact: true }).click()
        await page.getByRole('textbox', { name: 'Thread name' }).fill('日本語の会話')
        await page.getByRole('button', { name: 'Save name' }).click()
        await expect(page.locator('#title')).toHaveText('日本語の会話')
        await page.getByRole('dialog', { name: '日本語の会話' }).getByRole('button', { name: 'Close' }).click()
      }
      expect(session.types.every(binary => binary === (mode === 'compressed'))).toBe(true)
    }
    expect(upgrades).toEqual([
      ['/compressed', offers], ['/disabled', offers], ['/legacy', offers], ['/legacy', undefined],
    ])
    expect(sessions.map(s => s.methods.filter(method => method === 'initialize').length)).toEqual([1, 1, 0, 1])
    expect(sessions.map(s => s.methods.filter(method => method === 'thread/name/set').length)).toEqual([1, 0, 0, 0])
    expect(failures).toEqual([])
  } finally {
    for (const peer of sockets.clients) peer.terminate()
    sockets.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
