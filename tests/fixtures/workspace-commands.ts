import { crc32 } from 'node:zlib'
import type { WebSocketRoute } from '@playwright/test'

type Frame = { id?: string | number; method?: string; params?: Record<string, unknown> }
const fixtureName = '0123456789abcdef0123456789abcdef'
const capText = 256 * 1024
const defaultContents = new Map<string, Buffer>([
  ['example.txt', Buffer.from('line 1\n\t<img src="x">\n')],
  ['large.log', Buffer.alloc(capText + 17, 97)],
  ['binary.zip', Buffer.from([0, 255, 128, 10, 13, 1])],
  ['pixel.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC', 'base64')],
])

export function mockWorkspaceCommands() {
  const contents = new Map(defaultContents)
  const repositoryRoots = new Map<string, string>()
  let available = false
  let hold: { filename: string; mode: 'range' | 'complete' } | undefined
  const operations = new WeakMap<WebSocketRoute, Map<string, {
    id: Frame['id']; write: (bytes?: Buffer, close?: boolean) => void
  }>>()
  const uploaded = new Map<string, Buffer>()
  const held: Array<() => void> = []

  return {
    contents, uploaded, repositoryRoots,
    enable() { available = true },
    release() { held.shift()?.() },
    holdDownload(filename = 'binary.zip') { hold = { filename, mode: 'complete' } },
    holdRange(filename: string) { hold = { filename, mode: 'range' } },
    handle(socket: WebSocketRoute, frame: Frame) {
      const send = (value: object) => socket.send(JSON.stringify(value))
      const respond = (id: Frame['id'], result: unknown) => send({ id, result })
      const params = frame.params ?? {}
      const processId = String(params.processId)
      if (!operations.has(socket)) operations.set(socket, new Map())
      const running = operations.get(socket)!
      const done = (id: Frame['id'], exitCode = 0) => {
        running.delete(processId)
        respond(id, { exitCode, stdout: '', stderr: '' })
      }
      const output = (stream: 'stdout' | 'stderr', bytes: string | Buffer) => send({
        method: 'command/exec/outputDelta',
        params: { processId, stream, deltaBase64: Buffer.from(bytes).toString('base64'), capReached: false },
      })
      if (frame.method === 'command/exec/terminate') {
        const pending = running.get(processId)
        if (pending) done(pending.id, 137)
        respond(frame.id, {})
        return
      }
      if (frame.method === 'command/exec/write') {
        const pending = running.get(processId)
        if (!pending) throw new Error('No fixture command for stdin write.')
        respond(frame.id, {})
        pending.write(typeof params.deltaBase64 === 'string' ? Buffer.from(params.deltaBase64, 'base64') : undefined,
          params.closeStdin === true)
        return
      }
      if (!available) {
        send({ id: frame.id, error: { code: -32601, message: 'Fixture does not support Python commands' } })
        return
      }
      const [executable, isolated, inline, script, ...args] = params.command as string[]
      if (executable !== 'python3' || isolated !== '-I' || inline !== '-c' || params.sandboxPolicy) {
        throw new Error('Unexpected fixture command.')
      }
      if (script.includes('sys.version_info')) {
        running.set(processId, { id: frame.id, write: (_, close) => { if (close) done(frame.id) } })
        output('stdout', JSON.stringify({ version: [3, 11, 1], platform: 'linux', read: true, upload: true }))
        return
      }
      if (script.includes('O_TMPFILE')) {
        const [directory, source, size, filename] = args
        if (source !== 'cwd' && source !== 'configured') throw new Error('Invalid upload destination source.')
        const chunks: Buffer[] = []
        running.set(processId, { id: frame.id, write(bytes, close) {
          if (bytes) chunks.push(bytes)
          if (!close) return
          const packet = Buffer.concat(chunks)
          const content = packet.subarray(0, -4)
          const checksum = crc32(content)
          if (content.length !== Number(size) || packet.readUInt32BE(content.length) !== checksum) throw new Error('Invalid upload packet.')
          const publish = () => {
            if (!running.has(processId)) return
            if (filename === 'denied.bin') {
              output('stderr', JSON.stringify({ error: 'io', errno: 13 }))
              done(frame.id, 1)
              return
            }
            const name = `${fixtureName}-${filename}`
            uploaded.set(`${directory}/${name}`, content)
            output('stdout', JSON.stringify({ name, size: Number(size), crc32: checksum }))
            done(frame.id)
          }
          if (/^hold/.test(filename)) held.push(publish)
          else publish()
        } })
        output('stdout', 'R\n')
        return
      }
      const [path, mode, offset, max] = args
      if (mode === 'repository') {
        output('stderr', JSON.stringify({ root: repositoryRoots.get(path) ?? null }))
        done(frame.id)
        return
      }
      const content = uploaded.get(path) ?? contents.get(path) ?? contents.get(path.split('/').at(-1)!)
      if (!content) {
        output('stderr', JSON.stringify({ error: 'io', errno: 2 }))
        done(frame.id, 1)
        return
      }
      const info = { kind: 'file', size: content.length, modifiedMs: 1_000_000 }
      if (mode === 'complete' && content.length > Number(max)) {
        output('stderr', JSON.stringify({ error: 'too_large' }))
        done(frame.id, 1)
        return
      }
      if (hold && mode === hold.mode && path.endsWith('/' + hold.filename)) {
        hold = undefined
        const chunk = content.subarray(Number(offset), Number(offset) + Number(max))
        running.set(processId, { id: frame.id, write() {} })
        if (chunk.length) output('stdout', chunk.subarray(0, 2))
        held.push(() => {
          if (!running.has(processId)) return
          if (chunk.length > 2) output('stdout', chunk.subarray(2))
          output('stderr', JSON.stringify({ ...info, count: chunk.length, crc32: crc32(chunk),
            eof: Number(offset) + chunk.length >= content.length }))
          done(frame.id)
        })
        return
      }
      if (mode === 'stat') output('stderr', JSON.stringify(info))
      else {
        const chunk = content.subarray(Number(offset), Number(offset) + Number(max))
        if (chunk.length) output('stdout', chunk)
        output('stderr', JSON.stringify({ ...info, count: chunk.length, crc32: crc32(chunk),
          eof: Number(offset) + chunk.length >= content.length }))
      }
      done(frame.id)
    },
  }
}
