import { isThreadId } from '../codex/wire.ts'
import type { Thread } from '../protocol/generated/v2/Thread.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import type { Turn } from '../protocol/generated/v2/Turn.ts'
import { isRecord } from '../rpc/client.ts'
import type { Conversation, TurnView } from './conversation.ts'

const statuses = {
  pendingInit: 'Starting',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
  shutdown: 'Closed',
  notFound: 'Unavailable',
} as const

type Status = keyof typeof statuses
type Progress = { status?: Status; message?: string; turnId?: string }
type EventProgress = Progress & { id: string; path?: string; initial?: boolean; activityCompletion?: boolean }

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function excerpt(value: unknown) {
  const body = text(value)?.replace(/\s+/g, ' ')
  if (!body || body.length <= 180) return body
  return `${body.slice(0, 179)}…`
}

function spawnSource(thread?: Thread) {
  const source: unknown = thread?.source
  if (isRecord(source) && isRecord(source.subAgent) && isRecord(source.subAgent.thread_spawn)) {
    return source.subAgent.thread_spawn
  }
}

function pathOf(thread?: Thread) {
  return text(spawnSource(thread)?.agent_path)
}

export function subagentTargets(item?: ThreadItem): string[] {
  if (item?.type === 'collabAgentToolCall' && Array.isArray(item.receiverThreadIds)) {
    return [...new Set(item.receiverThreadIds.filter(isThreadId))]
  }
  if (item?.type === 'subAgentActivity' && isThreadId(item.agentThreadId)) return [item.agentThreadId]
  return []
}

export function withSubagentTargets(item: ThreadItem, previous?: ThreadItem): ThreadItem {
  if (item.type !== 'collabAgentToolCall' || item.tool !== 'wait'
    || previous?.type !== 'collabAgentToolCall' || previous.tool !== 'wait') return item
  // The wait completion can return only the targets that finished.
  const targets = subagentTargets(item)
  const combined = [...new Set([...subagentTargets(previous), ...targets])]
  return combined.length === targets.length ? item : { ...item, receiverThreadIds: combined }
}

function itemProgress(item?: ThreadItem): EventProgress[] {
  const targets = subagentTargets(item)
  if (item?.type === 'subAgentActivity') {
    const status = item.kind === 'started' ? 'running' : item.kind === 'completed' ? 'completed'
      : item.kind === 'interrupted' ? 'interrupted' : undefined
    return targets.map(id => ({
      id, status, path: text(item.agentPath), initial: item.kind === 'started', activityCompletion: item.kind === 'completed',
    }))
  }
  if (item?.type !== 'collabAgentToolCall') return []
  const states = item.agentsStates
  return targets.map(id => {
    const state = isRecord(states) && Object.hasOwn(states, id) ? states[id] : undefined
    const raw = isRecord(state) ? state.status : undefined
    const status = raw === 'errored' ? 'failed'
      : typeof raw === 'string' && Object.hasOwn(statuses, raw) ? raw as Status : undefined
    return {
      id, status, message: isRecord(state) ? excerpt(state.message) : undefined,
      initial: item.tool === 'spawnAgent',
    }
  })
}

function apply(progress: Map<string, Progress>, { id, status, message, turnId, initial, activityCompletion }: EventProgress) {
  const current = progress.get(id)
  // Spawn reports an initial target snapshot. Child events can arrive first.
  if (initial && !terminal(status) && current?.status && current.status !== 'pendingInit') {
    status = undefined
    message = undefined
  }
  // Activity can announce the end before or after the specific turn result.
  if (activityCompletion && (current?.status === 'failed' || current?.status === 'interrupted')) status = undefined
  const next = {
    status: status ?? current?.status,
    message: message ?? current?.message,
    turnId: turnId ?? (!status || status === current?.status ? current?.turnId : undefined),
  }
  if (!current || next.status !== current.status || next.message !== current.message
    || next.turnId !== current.turnId) progress.set(id, next)
}

function terminal(status?: Status) {
  return status && status !== 'pendingInit' && status !== 'running'
}

function keepTerminalTurn(latest?: Progress, known?: Progress) {
  if (!known?.turnId || latest?.turnId !== known.turnId || !terminal(known.status)) return latest
  return { ...known, message: known.message ?? latest.message }
}

function turnProgress(turn?: TurnView): Progress | undefined {
  if (!turn) return
  if (turn.status === 'inProgress') return { status: 'running', turnId: turn.id }
  const messages = [...turn.items.values()].reverse().flatMap(({ item, completed }) => {
    if (!completed || item?.type !== 'agentMessage' || item.phase === 'commentary') return []
    return [item.text]
  })
  return { status: turn.status, turnId: turn.id, message: excerpt(turn.error ?? messages.find(value => text(value))) }
}

function subagentTurnResult(turn: Turn): Progress {
  if (turn.status === 'inProgress') return { status: 'running', turnId: turn.id }
  const message = [...turn.items].reverse().find(item => item.type === 'agentMessage' && item.phase !== 'commentary' && text(item.text))
  return {
    status: turn.status, turnId: turn.id,
    message: excerpt(turn.error?.message ?? (message?.type === 'agentMessage' ? message.text : undefined)),
  }
}

export class SubagentProgress {
  private readonly live = new Map<string, Progress>()
  private readonly retained = new Map<string, Progress>()
  private readonly paths = new Map<string, string>()
  private saved = new Map<string, Progress>()

  reset(sameEndpoint: boolean) {
    this.saved.clear()
    if (!sameEndpoint) {
      this.retained.clear()
      this.paths.clear()
    } else for (const [id, progress] of this.live) {
      const previous = this.retained.get(id)
      const current = progress.status === 'running' ? keepTerminalTurn(progress, previous) : progress
      const outcome = !current?.status ? previous : terminal(current.status) ? current : undefined
      this.retained.set(id, { ...outcome, message: current?.message ?? previous?.message })
    }
    this.live.clear()
  }

  knows(id: string) { return this.live.has(id) || this.saved.has(id) || this.retained.has(id) }
  observation(id: string) { return this.live.get(id) }

  observe(item: ThreadItem) {
    const updates = itemProgress(item)
    for (const update of updates) {
      if (update.path) this.paths.set(update.id, update.path)
      apply(this.live, update)
    }
    return updates.length > 0
  }

  observeTurn(id: string, turn: TurnView) {
    const progress = turnProgress(turn)
    if (progress) apply(this.live, { id, ...progress })
  }

  recordTurnSummary(id: string, turn: Turn) {
    const result = subagentTurnResult(turn)
    const known = this.retained.get(id)
    const confirmed = keepTerminalTurn(result, known) ?? result
    if (terminal(confirmed.status)) this.retained.set(id, confirmed)
    return confirmed
  }

  useHistory(conversation?: Conversation) {
    const saved = new Map<string, Progress>()
    for (const turn of conversation?.turns.values() ?? []) {
      for (const view of turn.items.values()) {
        if (!view.completed) continue
        for (const update of itemProgress(view.item)) {
          if (update.path && !this.paths.has(update.id)) this.paths.set(update.id, update.path)
          apply(saved, update)
        }
      }
    }
    this.saved = saved
  }

  label(id: string, thread?: Thread, eventPath?: string) {
    const spawn = spawnSource(thread)
    return pathOf(thread) || text(eventPath) || this.paths.get(id)
      || [text(thread?.agentNickname) ?? text(spawn?.agent_nickname),
        text(thread?.agentRole) ?? text(spawn?.agent_role)].filter(Boolean).join(' · ') || id
  }

  hasPath(id: string, thread?: Thread) { return !!(pathOf(thread) || this.paths.get(id)) }

  acceptsInput(thread: Thread, previous?: Thread) {
    const capability = thread.canAcceptDirectInput
    return capability === true || (capability === undefined && previous?.canAcceptDirectInput !== false
      && !pathOf(previous) && !this.hasPath(thread.id, thread))
  }

  row(thread: Thread, conversation?: Conversation, snapshot?: Progress) {
    const { id, status } = thread
    const live = this.live.get(id)
    const saved = this.saved.get(id)
    const retained = this.retained.get(id)
    const displayed = turnProgress([...conversation?.turns.values() ?? []].at(-1))
    const turn = keepTerminalTurn(keepTerminalTurn(snapshot ?? displayed, displayed), retained)
    const liveObsolete = (live?.status === 'pendingInit' && (turn || status.type === 'active'))
      || (live?.status === 'running' && live.turnId && live.turnId === turn?.turnId && terminal(turn.status))
    const progress = live?.status && !liveObsolete ? live : turn ?? (terminal(saved?.status) ? saved : retained)
    return {
      id, name: this.label(id, thread),
      status: progress?.status ? statuses[progress.status] : status.type === 'active' ? 'Running' : status.type === 'systemError' ? 'Failed'
        : status.type === 'idle' ? 'Idle' : 'Unknown',
      excerpt: progress?.message ?? live?.message ?? turn?.message ?? displayed?.message ?? saved?.message ?? retained?.message,
    }
  }
}
