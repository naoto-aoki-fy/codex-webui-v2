import type { CodexClient } from '../codex/client.ts'
import { stdinChunkLimit } from '../codex/command-exec.ts'
import { RpcRemoteError } from '../rpc/client.ts'
import { absoluteCommandPath } from '../workspace/filesystem.ts'
import macos from './scripts/macos.py?raw'
import windows from './scripts/windows.py?raw'
import storage from './scripts/storage.py?raw'

export const historyStorage = [macos, windows, storage].join('\n')

export type HistoryOS = 'linux' | 'macos' | 'windows'

export function historyOS(value: unknown): HistoryOS | undefined {
  if (value === 'linux' || value === 'macos' || value === 'windows') return value
}

export function historyPath(value: string, os: HistoryOS) {
  if (new TextEncoder().encode(value).length > 4096) return false
  if (os !== 'windows') return absoluteCommandPath(value)
  if (value.startsWith('\\\\?\\')) value = value.slice(4)
  if (/[\uD800-\uDFFF]/u.test(value) || !/^[a-z]:[\\/]/i.test(value)) return false
  return value.length === 3 || value.slice(3).replace(/[\\/]$/, '').split(/[\\/]/).every(part => part && !/[ .]$/.test(part)
    && !/[\x00-\x1f<>:"|?*]/.test(part)
    && !/^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i.test(part.split('.')[0].trimEnd()))
}

const policy = { type: 'dangerFullAccess' } as const
const pythonVersion = 'if sys.version_info >= (3, 8) else sys.exit(1)'
const probe = "import sys; print('python3') " + pythonVersion
const windowsProbe = 'import json, sys; print(json.dumps(sys.executable)) ' + pythonVersion
// Windows limits the entire command line to 32,767 UTF-16 characters. Send
// the fixed source and UTF-8 request separately from the launch arguments.
const bootstrap = [
  'import json, sys',
  "print('ready', flush=True)",
  'data = json.loads(sys.stdin.buffer.read(512 * 1024 + 1))',
  "sys.argv = ['-c', data[1]]",
  "exec(compile(data[0], '<codex-history>', 'exec'))",
].join('\n')

export class HistoryCommand {
  private runtime?: Promise<string | undefined>

  constructor(private client: CodexClient, readonly os: HistoryOS) {}

  private async detect() {
    const windows = this.os === 'windows'
    const candidates = windows ? [['python.exe'], ['py.exe', '-3'], ['python3.exe']] : [['python3']]
    for (const argv of candidates) {
      let result
      try {
        result = await this.execute([...argv, '-I', '-c', windows ? windowsProbe : probe], windows ? 32 * 1024 : 64, 2_500)
      } catch (error) {
        // A policy or transport failure must not try another launcher.
        if (error instanceof RpcRemoteError && error.commandStartFailed) continue
        throw error
      }
      if (result.exitCode !== 0) continue
      if (!windows) {
        if (result.stdout.trim() === 'python3') return argv[0]
        continue
      }
      // Run the verified interpreter directly so command cancellation can
      // terminate the helper even when discovery needed a launcher process.
      let executable: unknown
      try { executable = JSON.parse(result.stdout) } catch { continue }
      if (typeof executable === 'string' && historyPath(executable, 'windows') && /\.exe$/i.test(executable)) {
        return executable
      }
    }
  }

  async run(script: string, request: object, stdoutLimit: number, timeout?: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const program = this.os === 'linux' ? 'python3' : await (this.runtime ??= this.detect().catch(error => {
      this.runtime = undefined
      throw error
    }))
    signal?.throwIfAborted()
    if (!program) return
    const args = JSON.stringify(request)
    if (this.os !== 'windows') return this.execute([program, '-I', '-c', script, args], stdoutLimit, timeout, signal)
    const payload = new TextEncoder().encode(JSON.stringify([script, args]))
    if (payload.length > 512 * 1024) throw new Error('The history helper input exceeded its limit.')
    const result = await this.execute([program, '-I', '-c', bootstrap], stdoutLimit + 7, timeout, signal, payload)
    if (result.exitCode === 0 && !result.stdout.startsWith('ready\r\n') && !result.stdout.startsWith('ready\n')) {
      throw new Error('App Server returned an invalid history helper response.')
    }
    return { ...result, stdout: result.stdout.slice(result.stdout.indexOf('\n') + 1) }
  }

  private async execute(argv: string[], stdoutLimit: number, timeout?: number, signal?: AbortSignal, payload?: Uint8Array) {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let stdout = ''
    const exitCode = await this.client.commands.run(argv, {
      sandboxPolicy: policy, stdoutLimit, stderrLimit: 2048, signal,
      ...(timeout === undefined ? { disableTimeout: true } : { timeoutMs: timeout }),
      output: (stream, bytes) => { if (stream === 'stdout') stdout += decoder.decode(bytes, { stream: true }) },
      ...(payload && { input: async (write) => {
        for (let offset = 0; offset < payload.length; offset += stdinChunkLimit) {
          await write(payload.subarray(offset, offset + stdinChunkLimit))
        }
      } }),
    })
    return { exitCode, stdout: stdout + decoder.decode() }
  }
}
