import type { ClientRequest, Results } from '../protocol/generated/mvp.ts'
import type { CommandExecOutputDeltaNotification as Output } from '../protocol/generated/v2/CommandExecOutputDeltaNotification.ts'
import { isRecord } from '../rpc/client.ts'

export type ClientParams = { [Request in ClientRequest as Request['method']]: Request['params'] }

type Method = 'command/exec' | 'command/exec/write' | 'command/exec/terminate'
type Call = <M extends Method>(
  method: M, params: ClientParams[M], signal?: AbortSignal, responseTimeoutMs?: number,
) => Promise<Results[M]>

type Options = {
  cwd?: string
  sandboxPolicy?: ClientParams['command/exec']['sandboxPolicy']
  timeoutMs: number
  responseTimeoutMs?: number
  stdoutLimit: number
  stderrLimit: number
  signal?: AbortSignal
  output?: (stream: Output['stream'], bytes: Uint8Array<ArrayBuffer>) => void
  // Interactive helpers announce readiness on stdout before any stdin writes.
  input?: (write: (bytes: Uint8Array) => Promise<void>, signal: AbortSignal) => Promise<void>
}

export const stdinChunkLimit = 64 * 1024

function base64(bytes: Uint8Array) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary)
}

type Running = { receive(delta: Output): void; abort(reason: Error): void }

export class CommandExecutionLimitError extends Error {
  constructor() {
    super('Wait for another workspace operation to finish.')
  }
}

export class CommandExecution {
  private serial = 0
  private retired?: Error
  private readonly running = new Map<string, Running>()

  constructor(private readonly call: Call) {}

  output(delta: Output) { this.running.get(delta.processId)?.receive(delta) }

  invalidOutput(params: unknown) {
    if (isRecord(params) && typeof params.processId === 'string') {
      this.running.get(params.processId)?.abort(new Error('Invalid command output.'))
    }
  }

  retire(reason: Error) {
    this.retired = reason
    for (const execution of this.running.values()) execution.abort(reason)
    this.running.clear()
  }

  async run(command: string[], options: Options) {
    if (this.retired) throw this.retired
    options.signal?.throwIfAborted()
    if (this.running.size >= 16) throw new CommandExecutionLimitError()
    const processId = `webui-command-${++this.serial}`
    const controller = new AbortController()
    const { signal } = controller
    const abort = () => controller.abort(options.signal?.reason)
    const limits = { stdout: options.stdoutLimit, stderr: options.stderrLimit }
    const counts = { stdout: 0, stderr: 0 }
    const timer = setTimeout(() => controller.abort(new Error('Workspace command timed out.')), options.timeoutMs + 1000)
    let ready!: () => void
    const started = new Promise<void>(resolve => { ready = resolve })
    let finished = false
    const terminate = () => {
      if (!finished && !this.retired) void this.call('command/exec/terminate', { processId }, AbortSignal.timeout(2000)).catch(() => {})
    }
    options.signal?.addEventListener('abort', abort, { once: true })
    this.running.set(processId, {
      abort: reason => controller.abort(reason),
      receive: ({ stream, deltaBase64, capReached }) => {
        if (signal.aborted) return
        try {
          const remaining = limits[stream] - counts[stream]
          if (capReached || deltaBase64.length > Math.ceil(remaining / 3) * 4) {
            throw new Error('Workspace command output exceeded its limit.')
          }
          const binary = atob(deltaBase64)
          if (binary.length > remaining) throw new Error('Workspace command output exceeded its limit.')
          const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
          counts[stream] += bytes.length
          options.output?.(stream, bytes)
          if (stream === 'stdout' && bytes.length) ready()
        } catch (error) {
          controller.abort(error)
        }
      },
    })
    signal.addEventListener('abort', terminate, { once: true })
    try {
      const completion = this.call('command/exec', {
        command, processId, cwd: options.cwd, sandboxPolicy: options.sandboxPolicy, streamStdoutStderr: true,
        streamStdin: !!options.input, timeoutMs: options.timeoutMs,
        // 0.171.0 sets capReached even when the stream exactly fills the cap.
        outputBytesCap: Math.max(options.stdoutLimit, options.stderrLimit) + 1,
      }, signal, options.responseTimeoutMs).then(result => {
        finished = true
        return result.exitCode
      })
      let input: Promise<void> | undefined
      if (options.input) {
        const produce = options.input
        input = Promise.race([started, completion]).then(async first => {
          if (first !== undefined || finished) return
          await produce(async bytes => {
            signal.throwIfAborted()
            if (bytes.length > stdinChunkLimit) throw new Error('Command input chunk is too large.')
            await this.call('command/exec/write', { processId, deltaBase64: base64(bytes) }, signal)
          }, signal)
          signal.throwIfAborted()
          await this.call('command/exec/write', { processId, closeStdin: true }, signal)
        })
      }
      const [exitCode] = await Promise.all([completion, input])
      signal.throwIfAborted()
      return exitCode
    } catch (error) {
      if (!signal.aborted) controller.abort(error)
      throw error
    } finally {
      this.running.delete(processId)
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      signal.removeEventListener('abort', terminate)
    }
  }
}
