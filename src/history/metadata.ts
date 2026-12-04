import type { CodexClient } from '../codex/client.ts'
import type { Thread } from '../protocol/generated/v2/Thread.ts'
import type { ModeKind } from '../protocol/generated/ModeKind.ts'
import { isRecord, RpcRemoteError } from '../rpc/client.ts'
import { HistoryCommand, historyPath, historyStorage, type HistoryOS } from './command.ts'
import extract from './scripts/extract.py?raw'

const script = historyStorage + '\n' + extract
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const outputLimit = 128 * 1024

export type MessageKind = 'userMessage' | 'agentMessage'
export type Field = { status: 'recorded'; value: string } | { status: 'conflict' | 'unspecified' | 'unavailable' }
export type Attribution = { model: Field; effort: Field }
export type TurnMode = { status: 'recorded'; value: ModeKind } | { status: 'conflict' }
export type InProgressMetadata = Attribution & { id: string; mode?: TurnMode }
export type ItemMetadata = { timestamp: number | null; model?: Field; effort?: Field }
export type TurnMetadata = {
  ownerId: string
  inherited: boolean
  items: Map<string, ItemMetadata>
  mode?: TurnMode
  attribution?: Attribution
  singleResponse?: Attribution
}
export type Target = { id: string; items: Record<string, MessageKind> }
export type Snapshot = { source: string; incompleteLineage?: boolean; turns: Map<string, TurnMetadata> }

export function unavailableInProgressMetadata(id: string): InProgressMetadata {
  return { id, model: { status: 'unavailable' }, effort: { status: 'unavailable' } }
}

const unavailable = {
  source: 'Codex history source could not be verified.',
  unsupported: 'Local history is unavailable at this App Server location.',
  lineage: 'Codex rollout lineage could not be verified.',
  sqlite: 'The SQLite history index is unavailable.',
  zstd: 'zstd is required on App Server for this compressed history.',
  changed: 'Codex history changed during recovery. Refresh historical metadata to try again.',
  limit: 'Historical metadata recovery reached its resource limit.',
  invalid: 'Codex history could not be read completely.',
} as const

export class HistoryChanged extends Error {
  constructor() { super(unavailable.changed) }
}

const invalid = 'App Server returned invalid historical metadata.'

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

function attribution(value: unknown): Attribution {
  if (!isRecord(value)) throw new Error(invalid)
  const model = field(value.model, false)
  const effort = field(value.effort, true)
  if (!model || !effort) throw new Error(invalid)
  return { model, effort }
}

function turnMode(entry: Record<string, unknown>): TurnMode | undefined {
  if (!('mode' in entry)) return
  const mode = entry.mode
  if (isRecord(mode)) {
    if (mode.status === 'recorded' && (mode.value === 'plan' || mode.value === 'default')) {
      return { status: 'recorded', value: mode.value }
    }
    if (mode.status === 'conflict' && !('value' in mode)) return { status: 'conflict' }
  }
  throw new Error(invalid)
}

function metadataReply(value: unknown, threadId: string) {
  if (!isRecord(value) || value.version !== 1 || value.threadId !== threadId) throw new Error(invalid)
  if (value.status === 'changed') throw new HistoryChanged()
  if (typeof value.status === 'string' && Object.hasOwn(unavailable, value.status)) {
    throw new Error(unavailable[value.status as keyof typeof unavailable])
  }
  if (value.status !== 'ok' || typeof value.indexUsed !== 'boolean' || typeof value.source !== 'string' || !/^[a-f0-9]{64}$/.test(value.source)
    || (value.incompleteLineage !== undefined && typeof value.incompleteLineage !== 'boolean')
    || !Array.isArray(value.turns)) throw new Error(invalid)
  return { payload: value, source: value.source, incompleteLineage: value.incompleteLineage, turns: value.turns }
}

export function parseInProgressMetadata(raw: unknown, threadId: string, turnId: string): InProgressMetadata | undefined {
  const value = metadataReply(raw, threadId)
  if (value.turns.length) throw new Error(invalid)
  const entry = value.payload.inProgress
  if (entry === null) return
  if (!isRecord(entry) || entry.id !== turnId) throw new Error(invalid)
  const mode = turnMode(entry)
  return { id: turnId, ...attribution(entry), ...(mode && { mode }) }
}

export function parseMetadata(raw: unknown, threadId: string, targets: Target[], legacy = false): Snapshot {
  const value = metadataReply(raw, threadId)
  if ('inProgress' in value.payload || value.turns.length > targets.length) throw new Error(invalid)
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
    if (!legacy && 'singleResponse' in turn) throw new Error(invalid)
    turns.set(turn.id, {
      ownerId: turn.ownerId, inherited: turn.inherited, items,
      mode: turnMode(turn),
      attribution: 'attribution' in turn ? attribution(turn.attribution) : undefined,
      singleResponse: 'singleResponse' in turn ? attribution(turn.singleResponse) : undefined,
    })
  }
  return { source: value.source, incompleteLineage: value.incompleteLineage, turns }
}

function historySource(thread: Thread, threadId: string, os: HistoryOS) {
  const { id, path, historyMode, forkedFromId } = thread
  if (id !== threadId || !uuid.test(id) || !path || !historyPath(path, os)
    || (historyMode !== 'legacy' && historyMode !== 'paginated')
    || (forkedFromId != null && !uuid.test(forkedFromId))) {
    throw new Error(unavailable.source)
  }
  return { threadId: id, rolloutPath: path, mode: historyMode, forkedFromId: forkedFromId ?? null }
}

async function readMetadata(command: HistoryCommand, request: object, signal: AbortSignal): Promise<unknown> {
  const runtime = 'The metadata helper could not run. Check Python 3.8 or newer on App Server.'
  if (new TextEncoder().encode(JSON.stringify(request)).length > 60 * 1024) throw new Error(unavailable.limit)
  let result
  try {
    result = await command.run(script, request, outputLimit, 10_000, signal)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof RpcRemoteError && error.commandStartFailed) throw new Error(runtime)
    throw new Error(error instanceof RpcRemoteError
      ? 'App Server rejected the outside-sandbox metadata command. Server policy must allow it.'
      : 'The historical metadata command could not finish.')
  }
  if (!result || result.exitCode !== 0 || !result.stdout) throw new Error(runtime)
  return JSON.parse(result.stdout)
}

async function readSource(client: CodexClient, threadId: string, signal: AbortSignal, os: HistoryOS, live = false) {
  const { thread } = await client.readThread(threadId, signal)
  // A newly started thread can advertise its rollout after the turn begins.
  if (live && thread.id === threadId && thread.path == null) throw new HistoryChanged()
  return historySource(thread, threadId, os)
}

async function verifySource(client: CodexClient, source: ReturnType<typeof historySource>, signal: AbortSignal, os: HistoryOS, live = false) {
  if (JSON.stringify(await readSource(client, source.threadId, signal, os, live)) !== JSON.stringify(source)) {
    throw new HistoryChanged()
  }
}

export async function recoverInProgressMetadata(
  client: CodexClient, codexHome: string, sqliteHome: string, threadId: string, turnId: string, signal: AbortSignal,
  command = new HistoryCommand(client, 'linux'),
) {
  const source = await readSource(client, threadId, signal, command.os, true)
  const raw = await readMetadata(command, { ...source, codexHome, sqliteHome, turns: [], inProgressTurnId: turnId }, signal)
  const result = parseInProgressMetadata(raw, threadId, turnId)
  await verifySource(client, source, signal, command.os, true)
  return result
}

export async function recoverMetadata(
  client: CodexClient, codexHome: string, sqliteHome: string, threadId: string, batches: Target[][], signal: AbortSignal,
  command = new HistoryCommand(client, 'linux'),
) {
  const source = await readSource(client, threadId, signal, command.os)
  const turns = new Map<string, TurnMetadata>()
  let revision: string | undefined
  let incompleteLineage = false
  for (const targets of batches) {
    const raw = await readMetadata(command, { ...source, codexHome, sqliteHome, turns: targets }, signal)
    const snapshot = parseMetadata(raw, threadId, targets, source.mode === 'legacy')
    if (revision !== undefined && revision !== snapshot.source) throw new HistoryChanged()
    revision = snapshot.source
    incompleteLineage ||= !!snapshot.incompleteLineage
    for (const [turnId, entry] of snapshot.turns) turns.set(turnId, entry)
  }
  await verifySource(client, source, signal, command.os)
  return { source: revision ?? '', incompleteLineage, turns }
}
