import script from './goal-texts.py?raw'
import type { CommandExecution } from '../codex/command-exec.ts'
import { isRecord, RpcRemoteError } from '../rpc/client.ts'

const goalCharacterLimit = 4000

export function validGoalText(text: string) {
  return !!text.trim() && [...text].length <= goalCharacterLimit && !/[\uD800-\uDFFF]/u.test(text)
}

export function validGoalDirectory(path: string) {
  return path === '' || (path.startsWith('/') && path.length <= 4096 && !/[\0\uD800-\uDFFF]/u.test(path)
    && !path.split('/').some(part => part === '.' || part === '..'))
}

export function validGoalFilename(name: unknown): name is string {
  return typeof name === 'string' && name.endsWith('.md') && !/[/\\\x00-\x1f\x7f\uD800-\uDFFF]/u.test(name)
}

type Request = { action: 'list' } | { action: 'read'; name: string }
  | { action: 'create'; name: string; text: string }
  | { action: 'update'; name: string; text: string; revision: string }
  | { action: 'delete'; name: string; revision: string }

const errors = new Map([
  ['directory', 'Use an absolute Goal text directory with no symbolic links.'],
  ['name', 'Enter a valid Markdown file name without a path.'],
  ['not_regular', 'Only regular Markdown files are supported.'],
  ['changed', 'The file changed since it was read. Reload saved texts and review the server version.'],
  ['too_large', 'The server file is too large to open.'],
  ['length', 'Enter a Goal text of 1 to 4,000 characters.'],
  ['encoding', 'The file must contain valid UTF-8 text.'],
  ['permission', 'App Server permissions do not allow this file operation.'],
  ['missing', 'The file is missing. Reload saved texts.'],
  ['exists', 'A file with that name already exists.'],
  ['io', 'App Server could not complete the file operation.'],
])

export class GoalTextError extends Error {}

export async function goalTextCommand(commands: CommandExecution, directory: string, request: Request) {
  if (!validGoalDirectory(directory)) throw new GoalTextError(errors.get('directory'))
  const { text, ...params } = { text: undefined, ...request }
  if (text !== undefined && !validGoalText(text)) throw new GoalTextError(errors.get('length'))
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let stdout = ''
  let result: unknown
  try {
    const exit = await commands.run(['python3', '-I', '-c', script, JSON.stringify({ directory, ...params })], {
      timeoutMs: 6000, stdoutLimit: 2 * 1024 * 1024, stderrLimit: 2048,
      output: (stream, bytes) => { if (stream === 'stdout') stdout += decoder.decode(bytes, { stream: true }) },
      input: text === undefined ? undefined : async write => {
        if (stdout !== 'R\n') throw new Error('Invalid Goal text helper handshake.')
        stdout = ''
        await write(new TextEncoder().encode(text))
      },
    })
    if (exit === 0) result = JSON.parse(stdout + decoder.decode())
  } catch (error) {
    if (error instanceof RpcRemoteError && (error.methodNotFound || error.commandStartFailed)) {
      throw new GoalTextError('App Server could not start the Goal text helper. Check command execution and Python 3.')
    }
    throw error
  }
  if (!isRecord(result)) throw new Error('Invalid Goal text response.')
  if (typeof result.error === 'string' && errors.has(result.error)) throw new GoalTextError(errors.get(result.error))
  if (request.action !== 'list' && request.action !== 'read' && Object.keys(result).length) {
    throw new Error('Invalid Goal text write receipt.')
  }
  return result
}
