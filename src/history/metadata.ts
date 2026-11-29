import type { CodexClient } from '../codex/client.ts'
import type { Thread } from '../protocol/generated/v2/Thread.ts'
import { isRecord, RpcRemoteError } from '../rpc/client.ts'
import { absoluteCommandPath } from '../workspace/filesystem.ts'
import storage from './scripts/storage.py?raw'
import extract from './scripts/extract.py?raw'

const script = storage + '\n' + extract
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const outputLimit = 128 * 1024

export type MessageKind = 'userMessage' | 'agentMessage'
export type Field = { status: 'recorded'; value: string } | { status: 'conflict' | 'unspecified' | 'unavailable' }
export type ItemMetadata = { timestamp: number | null; model?: Field; effort?: Field }
export type TurnMetadata = {
  ownerId: string
  inherited: boolean
  items: Map<string, ItemMetadata>
  singleResponse?: { model: Field; effort: Field }
}
export type Target = { id: string; items: Record<string, MessageKind> }
export type Snapshot = { source: string; incompleteLineage?: boolean; turns: Map<string, TurnMetadata> }

const unavailable = {
  source: 'Codex history source could not be verified.',
  lineage: 'Codex rollout lineage could not be verified.',
  sqlite: 'The SQLite history index is unavailable.',
  zstd: 'zstd is required on App Server for this compressed history.',
  changed: 'Codex history changed during recovery. Refresh historical metadata to try again.',
  limit: 'Historical metadata recovery reached its resource limit.',
  invalid: 'Codex history could not be read completely.',
} as const

export function timestampMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
}

function field(value: unknown, effort: boolean): Field | undefined {
  if (!isRecord(value)) return
  const { status } = value
  if (status === 'recorded' && typeof value.value === 'string' && value.value.length > 0
    && new TextEncoder().encode(value.value).length <= 128 && !/[\x00-\x1f\x7f]/.test(value.value)
    && (!effort || efforts.has(value.value))) return { status, value: value.value }
  if ((status === 'unavailable' || status === 'conflict' || (effort && status === 'unspecified'))
    && !('value' in value)) return { status }
}

export function parseMetadata(value: unknown, threadId: string, targets: Target[], legacy = false): Snapshot {
  const invalid = 'App Server returned invalid historical metadata.'
  if (!isRecord(value) || value.version !== 1 || value.threadId !== threadId) throw new Error(invalid)
  if (typeof value.status === 'string' && Object.hasOwn(unavailable, value.status)) {
    throw new Error(unavailable[value.status as keyof typeof unavailable])
  }
  if (value.status !== 'ok' || typeof value.indexUsed !== 'boolean' || typeof value.source !== 'string' || !/^[a-f0-9]{64}$/.test(value.source)
    || (value.incompleteLineage !== undefined && typeof value.incompleteLineage !== 'boolean')
    || !Array.isArray(value.turns) || value.turns.length > targets.length) throw new Error(invalid)
  const requested = new Map(targets.map(target => [target.id, target.items]))
  const turns = new Map<string, TurnMetadata>()
  for (const turn of value.turns) {
    if (!isRecord(turn) || typeof turn.id !== 'string' || turns.has(turn.id)
      || typeof turn.ownerId !== 'string' || !uuid.test(turn.ownerId)
      || turn.inherited !== (turn.ownerId !== threadId) || !Array.isArray(turn.items)) throw new Error(invalid)
    const expected = requested.get(turn.id)
    if (!expected || turn.items.length > Object.keys(expected).length) throw new Error(invalid)
    const items = new Map<string, ItemMetadata>()
    for (const item of turn.items) {
      if (!isRecord(item) || typeof item.id !== 'string' || items.has(item.id)
        || !Object.hasOwn(expected, item.id) || (item.timestamp !== null && !timestampMs(item.timestamp))) {
        throw new Error(invalid)
      }
      const model = field(item.model, false)
      const effort = field(item.effort, true)
      if (('model' in item || 'effort' in item) && (expected[item.id] !== 'agentMessage' || !model || !effort)) {
        throw new Error(invalid)
      }
      items.set(item.id, { timestamp: item.timestamp, model, effort })
    }
    let singleResponse: TurnMetadata['singleResponse']
    if ('singleResponse' in turn) {
      if (!legacy || !isRecord(turn.singleResponse)) throw new Error(invalid)
      const model = field(turn.singleResponse.model, false)
      const effort = field(turn.singleResponse.effort, true)
      if (!model || !effort) throw new Error(invalid)
      singleResponse = { model, effort }
    }
    turns.set(turn.id, { ownerId: turn.ownerId, inherited: turn.inherited, items, singleResponse })
  }
  return { source: value.source, incompleteLineage: value.incompleteLineage, turns }
}

function historySource(thread: Thread) {
  const { id, path, historyMode, forkedFromId } = thread
  if (!uuid.test(id) || !path || !absoluteCommandPath(path)
    || (historyMode !== 'legacy' && historyMode !== 'paginated')
    || (forkedFromId != null && !uuid.test(forkedFromId))) {
    throw new Error(unavailable.source)
  }
  return { threadId: id, rolloutPath: path, mode: historyMode, forkedFromId: forkedFromId ?? null }
}

export async function recoverMetadata(
  client: CodexClient, codexHome: string, sqliteHome: string, threadId: string, batches: Target[][], signal: AbortSignal,
) {
  const runtime = 'The metadata helper could not run. Check Python 3.8 or newer on App Server.'
  const source = historySource((await client.readThread(threadId, signal)).thread)
  const turns = new Map<string, TurnMetadata>()
  let revision: string | undefined
  let incompleteLineage = false
  for (const targets of batches) {
    const args = JSON.stringify({ ...source, codexHome, sqliteHome, turns: targets })
    if (new TextEncoder().encode(args).length > 60 * 1024) throw new Error(unavailable.limit)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let stdout = ''
    let exitCode: number
    try {
      exitCode = await client.commands.run(['python3', '-I', '-c', script, args], {
        sandboxPolicy: { type: 'dangerFullAccess' },
        timeoutMs: 10_000, stdoutLimit: outputLimit, stderrLimit: 2048, signal,
        output: (stream, bytes) => { if (stream === 'stdout') stdout += decoder.decode(bytes, { stream: true }) },
      })
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof RpcRemoteError && error.commandStartFailed) throw new Error(runtime)
      throw new Error(error instanceof RpcRemoteError
        ? 'App Server rejected the outside-sandbox metadata command. Server policy must allow it.'
        : 'The historical metadata command could not finish.')
    }
    if (exitCode !== 0 || !stdout) throw new Error(runtime)
    const snapshot = parseMetadata(JSON.parse(stdout + decoder.decode()), threadId, targets, source.mode === 'legacy')
    if (revision !== undefined && revision !== snapshot.source) throw new Error(unavailable.changed)
    revision = snapshot.source
    incompleteLineage ||= !!snapshot.incompleteLineage
    for (const [turnId, entry] of snapshot.turns) turns.set(turnId, entry)
  }
  if (JSON.stringify(historySource((await client.readThread(threadId, signal)).thread)) !== JSON.stringify(source)) {
    throw new Error(unavailable.changed)
  }
  return { source: revision ?? '', incompleteLineage, turns }
}
