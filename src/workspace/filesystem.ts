import probe from './scripts/probe.py?raw'
import reader from './scripts/read.py?raw'
import uploader from './scripts/upload.py?raw'
import { CommandExecution, stdinChunkLimit } from '../codex/command-exec.ts'
import { isRecord } from '../rpc/client.ts'

export const textLimit = 256 * 1024
export const imageLimit = 5 * 1024 * 1024
export const transferLimit = 10 * 1024 * 1024
export const uploadTotalLimit = 20 * 1024 * 1024
export const uploadCountLimit = 4

const decoder = new TextDecoder('utf-8', { fatal: true })
const table = Uint32Array.from({ length: 256 }, (_, index) => {
  for (let bit = 0; bit < 8; bit++) index = index & 1 ? (index >>> 1) ^ 0xedb88320 : index >>> 1
  return index
})

function crc32(bytes: Uint8Array, previous: number) {
  let value = ~previous
  for (const byte of bytes) value = table[(value ^ byte) & 255] ^ (value >>> 8)
  return ~value >>> 0
}

type Bytes = Uint8Array<ArrayBuffer>
type Progress = (received: number, total?: number) => void
type Metadata = { kind: 'file' | 'directory' | 'symlink' | 'other'; size: number; modifiedMs: number }
type RuntimeEnvironment = { python: string; sqlite?: string | null; zstd?: boolean }
type Capabilities = { read: boolean; upload: boolean; message: string; runtime?: RuntimeEnvironment }
type UploadSource = 'cwd' | 'configured'
const program = (script: string, ...args: string[]) => ['python3', '-I', '-c', script, ...args]
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)
export const absoluteCommandPath = (value: string) => value.length <= 4096 && !/[\0\uD800-\uDFFF]/u.test(value)
  && value.startsWith('/') && value.slice(1).split('/').every(part => part && part !== '.' && part !== '..')

function json(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    if (isRecord(value)) return value
  } catch {
    // Captured process output may contain OS diagnostics. Keep it out of the UI.
  }
  return {}
}

function metadata(value: Record<string, unknown>): Metadata {
  const { kind, size, modifiedMs } = value
  if ((kind === 'file' || kind === 'symlink' || kind === 'directory' || kind === 'other')
    && integer(size) && size >= 0 && integer(modifiedMs)) return { kind, size, modifiedMs }
  throw new Error('App Server returned invalid file metadata.')
}

function failure(code: number, stderr: string, source?: UploadSource): never {
  if (code === 124) throw new Error('Workspace command timed out.')
  const error = json(stderr)
  const directory = source === 'cwd' ? 'the current thread’s working directory' : 'the configured attachment directory'
  switch (error.error) {
    case 'directory_changed': throw new Error(`The upload destination was replaced during upload. Check ${directory}.`)
    case 'unsafe_directory': throw new Error(source === 'cwd'
      ? 'The thread’s working directory must be owned by the App Server user with mode 0700 or 0755 and be beneath trusted ancestors.'
      : 'Use an attachment directory owned by the App Server user with mode 0700 and beneath trusted ancestors.')
    case 'not_regular': throw new Error('Only regular files can be read. Symbolic links are skipped.')
    case 'too_large': throw new Error('The file exceeds the size limit for this operation.')
    case 'changed': throw new Error('The file changed during reading. Refresh its details.')
    case 'length':
    case 'checksum': throw new Error('Upload integrity check failed.')
    case 'io':
      if (error.errno === 28 || error.errno === 122) throw new Error('The attachment filesystem is out of space or quota.')
      if (error.errno === 17) throw new Error('Attachment destination already exists.')
      if (error.errno === 13 || error.errno === 1 || error.errno === 30) {
        throw new Error(source ? `Check that ${directory} is writable under the App Server sandbox.`
          : 'The file is inaccessible under the App Server sandbox.')
      }
      if (error.errno === 2) throw new Error(source ? `Check that ${directory} exists on the server.` : 'The file is missing.')
      if (error.errno === 20 || error.errno === 40) throw new Error('The path contains a symbolic link or an invalid directory.')
      if (source && (error.errno === 38 || error.errno === 95 || error.errno === 22)) {
        throw new Error('The attachment filesystem must support unnamed temporary files and hard-link publication.')
      }
  }
  throw new Error(source ? 'App Server could not publish the attachment. Check Python, the directory and sandbox.'
    : 'App Server could not read this file. Check Python and the sandbox.')
}

export class WorkspaceFilesystem {
  readonly session = {}
  private capability?: Promise<Capabilities>
  private checkPending = false
  capabilities?: Capabilities

  constructor(private readonly commands: CommandExecution, private readonly changed: () => void = () => {}) {}

  get checking() { return this.checkPending }

  check(refresh = false) {
    if (!this.capability || refresh) {
      const pending = this.probe().catch(() => ({
        read: false, upload: false,
        message: 'Python operations unavailable. Check that Python 3.8+ and sandboxed command execution work on the App Server, then recheck.',
      }))
      this.capability = pending
      this.checkPending = true
      void pending.then(result => {
        if (pending !== this.capability) return
        this.checkPending = false
        this.capabilities = result
        this.changed()
      })
    }
    return this.capability
  }

  private async probe(): Promise<Capabilities> {
    let stdout = ''
    const exit = await this.commands.run(program(probe), {
      timeoutMs: 4000, stdoutLimit: 2048, stderrLimit: 2048,
      output: (stream, bytes) => { if (stream === 'stdout') stdout += decoder.decode(bytes) },
      input: write => write(Uint8Array.of(0, 255)),
    })
    const info = json(stdout)
    if (exit !== 0 || !Array.isArray(info.version) || info.version.length !== 3
      || !info.version.every(part => integer(part) && part >= 0 && part <= 9999) || typeof info.platform !== 'string'
      || !/^[a-z0-9_-]{1,24}$/.test(info.platform) || typeof info.read !== 'boolean'
      || typeof info.upload !== 'boolean') throw new Error('Invalid Python probe.')
    const python = info.version.join('.')
    const sqlite = info.sqlite === null || (typeof info.sqlite === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(info.sqlite))
      ? info.sqlite : undefined
    const zstd = typeof info.zstd === 'boolean' ? info.zstd : undefined
    const label = `Python ${python} on ${info.platform}`
    return {
      read: info.read,
      upload: info.read && info.upload,
      runtime: { python, sqlite, zstd },
      message: info.read ? `${label} · ${info.upload ? 'File operations available' : 'Reads available. Upload primitives unavailable.'}`
        : `${label} · File operations require Linux, Python 3.8+ and descriptor support.`,
    }
  }

  async repositoryRoot(cwd: string, signal?: AbortSignal) {
    const { info } = await this.receive(cwd, 'repository', 0, 0, signal)
    const root = info.root
    if (root === null) return cwd
    if (root === '/' || (typeof root === 'string' && absoluteCommandPath(root)
      && (cwd === root || cwd.startsWith(root + '/')))) return root
    throw new Error('App Server returned an invalid repository root.')
  }

  async stat(path: string, signal?: AbortSignal) {
    const { info } = await this.receive(path, 'stat', 0, 0, signal)
    return metadata(info)
  }

  async read(path: string, offset: number, max: number, signal?: AbortSignal) {
    return this.readBytes(path, 'range', offset, max, signal)
  }

  async readComplete(path: string, max: number, signal?: AbortSignal) {
    return this.readBytes(path, 'complete', 0, max, signal)
  }

  private async readBytes(path: string, mode: 'range' | 'complete', offset: number, max: number, signal?: AbortSignal) {
    const result = await this.readChecked(path, mode, offset, max, signal)
    const bytes = new Uint8Array(result.count)
    let position = 0
    for (const chunk of result.chunks) {
      bytes.set(chunk, position)
      position += chunk.length
    }
    return { bytes, meta: result.meta, eof: result.eof }
  }

  async verify(path: string, size: number, expectedChecksum: number, cwd: string, signal: AbortSignal) {
    const { info, count, checksum } = await this.receive(path, 'complete', 0, size, signal, undefined, cwd, false)
    const meta = metadata(info)
    if (meta.kind !== 'file' || meta.size !== size || count !== size || info.count !== size
      || info.eof !== true || info.crc32 !== checksum || checksum !== expectedChecksum) {
      throw new Error('The uploaded file changed. Remove the reference and prepare a new attachment.')
    }
  }

  async download(path: string, signal?: AbortSignal, progress?: Progress) {
    const { chunks } = await this.readChecked(path, 'complete', 0, transferLimit, signal, progress)
    return new Blob(chunks, { type: 'application/octet-stream' })
  }

  private async readChecked(
    path: string, mode: 'range' | 'complete', offset: number, max: number, signal?: AbortSignal, progress?: Progress,
  ) {
    const { chunks, info, count, checksum } = await this.receive(path, mode, offset, max, signal, progress)
    const meta = metadata(info)
    const expected = Math.min(max, Math.max(0, meta.size - offset))
    if (meta.kind !== 'file' || info.count !== count || expected !== count || info.crc32 !== checksum
      || info.eof !== (count >= meta.size - offset) || (mode === 'complete' && count !== meta.size)) {
      throw new Error('File bytes did not match the transfer receipt.')
    }
    return { meta, chunks, count, eof: info.eof === true }
  }

  private async receive(
    path: string, mode: 'stat' | 'range' | 'complete' | 'repository', offset: number, max: number,
    signal?: AbortSignal, progress?: Progress, cwd?: string, retain = true,
  ) {
    if (!(absoluteCommandPath(path) || (mode === 'repository' && path === '/')) || !integer(offset) || offset < 0 || !integer(max) || max < 0 || max > transferLimit) {
      throw new Error('Enter a normalized absolute server file path and a supported read range.')
    }
    const capability = await this.check()
    signal?.throwIfAborted()
    if (!capability.read) throw new Error(capability.message)
    const chunks: Bytes[] = []
    let count = 0
    let checksum = 0
    let stderr = ''
    const exit = await this.commands.run(program(reader, path, mode, String(offset), String(max)), {
      signal, cwd, timeoutMs: max === 0 && mode !== 'complete' ? 5000 : 20_000, stdoutLimit: max, stderrLimit: 4096,
      output: (stream, bytes) => {
        if (stream === 'stdout') {
          count += bytes.length
          checksum = crc32(bytes, checksum)
          if (retain && bytes.length) chunks.push(bytes)
          progress?.(count)
        } else stderr += decoder.decode(bytes)
      },
    })
    if (exit !== 0) failure(exit, stderr)
    return { chunks, count, checksum, info: json(stderr) }
  }

  async upload(
    { path, source }: { path: string; source: UploadSource }, file: File, cwd: string, signal: AbortSignal, progress: Progress,
  ) {
    if (!absoluteCommandPath(path)) throw new Error('An absolute Linux upload destination is required.')
    if (file.size > transferLimit) throw new Error('Each attachment can be up to 10 MiB.')
    const capability = await this.check()
    signal.throwIfAborted()
    if (!capability.upload) throw new Error(capability.message)
    let stdout = ''
    let stderr = ''
    let checksum = 0
    const filename = file.name.replace(/[^a-zA-Z0-9._-]/gu, '_').slice(-100)
    const commandCwd = source === 'cwd' ? path : cwd.replace(/\/+$/, '')
    const exit = await this.commands.run(program(uploader, path, source, String(file.size), filename), {
      cwd: absoluteCommandPath(commandCwd) ? commandCwd : undefined, signal, timeoutMs: 25_000, stdoutLimit: 2048, stderrLimit: 4096,
      output: (stream, bytes) => {
        if (stream === 'stdout') stdout += decoder.decode(bytes)
        else stderr += decoder.decode(bytes)
      },
      input: async write => {
        if (stdout !== 'R\n') throw new Error('App Server did not confirm attachment readiness.')
        for (let offset = 0; offset < file.size; offset += stdinChunkLimit) {
          const bytes = new Uint8Array(await file.slice(offset, offset + stdinChunkLimit).arrayBuffer())
          checksum = crc32(bytes, checksum)
          await write(bytes)
          progress(offset + bytes.length, file.size)
        }
        const trailer = new DataView(new ArrayBuffer(4))
        trailer.setUint32(0, checksum)
        await write(new Uint8Array(trailer.buffer))
      },
    })
    if (exit !== 0) failure(exit, stderr, source)
    const receipt = stdout.startsWith('R\n') ? json(stdout.slice(2)) : {}
    if (receipt.size !== file.size || receipt.crc32 !== checksum || typeof receipt.name !== 'string'
      || !/^[a-f0-9]{32}-[a-zA-Z0-9._-]{1,100}$/.test(receipt.name)) {
      throw new Error('Upload outcome unconfirmed. Inspect the server directory before repeating it.')
    }
    return { path: `${path}/${receipt.name}`, checksum }
  }
}
