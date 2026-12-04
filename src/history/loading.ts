import { HistoryCommand } from './command.ts'
import {
  HistoryChanged, recoverInProgressMetadata, recoverMetadata, unavailableInProgressMetadata,
  type InProgressMetadata, type Snapshot, type Target, type TurnMode,
} from './metadata.ts'
import type { CodexClient } from '../codex/client.ts'
import type { Conversation, TurnView } from '../state/conversation.ts'

const encoder = new TextEncoder()
const liveRetryDelays = [500, 2000]
type LiveRead = {
  threadId: string
  turn: TurnView
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
  result?: InProgressMetadata
}
type ModeRecovery = {
  threadId: string
  inProgress: boolean
  modes: ReadonlyMap<string, TurnMode | undefined>
}

export function metadataBatches(conversation: Conversation, priority: readonly string[] = [], onlyTargets = false) {
  const batches: Target[][] = []
  let batch: Target[] = []
  let count = 0
  for (const id of new Set(onlyTargets ? priority : [...priority, ...[...conversation.turns.keys()].reverse()])) {
    const turn = conversation.turns.get(id)
    if (!turn || turn.status === 'inProgress' || encoder.encode(turn.id).length > 256) continue
    let items: Target['items'] = Object.create(null)
    let size = 0
    for (const [id, item] of turn.items) {
      if ((item.item?.type === 'userMessage' || item.item?.type === 'agentMessage') && encoder.encode(id).length <= 256) {
        if (size === 160) {
          items = Object.create(null)
          size = 0
          break
        }
        items[id] = item.item.type
        size++
      }
    }
    if (count + size > 160 || batch.length === 25) {
      batches.push(batch)
      if (batches.length === 4) return batches
      batch = []
      count = 0
    }
    batch.push({ id: turn.id, items })
    count += size
  }
  if (batch.length) batches.push(batch)
  return batches
}

/** Completed history and selected live turns have independent lifetimes. */
export class HistoryLoading {
  snapshot?: Snapshot
  status = ''
  private cachedTargets = new Map<string, string>()
  private pending?: { threadId: string; batches: Target[][]; sqliteHome: string; priority: string[]; onlyTargets: boolean }
  private running?: AbortController
  private timer?: ReturnType<typeof setTimeout>
  private readonly liveReads = new Map<string, LiveRead>()

  get loading() { return !!this.running && !this.running.signal.aborted }

  constructor(
    private readonly client: CodexClient, private readonly codexHome: string,
    private readonly changed: (recovery?: ModeRecovery) => void,
    private readonly command = new HistoryCommand(client, 'linux'),
  ) {}

  retain(previous: HistoryLoading | undefined) {
    if (!previous || (previous.codexHome !== this.codexHome || previous.command.os !== this.command.os)) return
    this.snapshot = previous.snapshot
    this.cachedTargets = new Map(previous.cachedTargets)
    this.status = previous.status
  }

  remove(turnIds: string[]) {
    for (const id of turnIds) {
      this.snapshot?.turns.delete(id)
      this.cachedTargets.delete(id)
    }
  }

  suspend() {
    for (const [id, read] of this.liveReads) this.retireLive(id, read)
    clearTimeout(this.timer)
    this.timer = undefined
    this.pending = undefined
    this.running?.abort()
    if (this.running) this.status = this.snapshot?.incompleteLineage ? 'Some inherited history could not be read.' : ''
  }

  clear() {
    this.suspend()
    this.snapshot = undefined
    this.cachedTargets.clear()
    this.status = ''
  }

  inProgress(threadId: string, turnId: string) {
    const read = this.liveReads.get(turnId)
    return read?.threadId === threadId ? read.result : undefined
  }

  syncInProgress(threadId: string | null, conversation: Conversation | undefined, sqliteHome: string) {
    for (const [id, read] of this.liveReads) {
      const turn = conversation?.turns.get(id)
      if (read.threadId !== threadId || turn !== read.turn || turn.status !== 'inProgress' || turn.failed) this.retireLive(id, read)
    }
    if (!threadId || !conversation) return
    for (const turn of conversation.turns.values()) {
      if (turn.status !== 'inProgress' || (conversation.reconnectingHistory && !turn.started) || turn.failed || this.liveReads.has(turn.id)) continue
      const read = { threadId, turn, controller: new AbortController() }
      this.liveReads.set(turn.id, read)
      void this.readLive(turn.id, read, sqliteHome, 0)
    }
  }

  private retireLive(id: string, read: LiveRead) {
    this.liveReads.delete(id)
    clearTimeout(read.timer)
    read.controller.abort()
  }

  private async readLive(id: string, read: LiveRead, sqliteHome: string, attempt: number) {
    const { signal } = read.controller
    let result: InProgressMetadata | undefined
    let verified = false
    let retry = true
    try {
      result = await recoverInProgressMetadata(this.client, this.codexHome, sqliteHome, read.threadId, id, signal, this.command)
      verified = true
    } catch (error) {
      retry = error instanceof HistoryChanged
    }
    if (signal.aborted) return
    if (verified) read.result = result
    const delay = liveRetryDelays[attempt]
    const needsRetry = retry && delay !== undefined && (!result?.mode || result.model.status === 'unavailable'
      || result.effort.status === 'unavailable')
    if (!needsRetry) read.result ??= unavailableInProgressMetadata(id)
    if (verified) this.changed({ threadId: read.threadId, inProgress: true, modes: new Map([[id, result?.mode]]) })
    else if (!needsRetry) this.changed()
    if (needsRetry && !signal.aborted) {
      read.timer = setTimeout(() => void this.readLive(id, read, sqliteHome, attempt + 1), delay)
    }
  }

  request(threadId: string, conversation: Conversation, sqliteHome: string, priority?: readonly string[], onlyTargets = false) {
    const pending = this.pending?.threadId === threadId ? this.pending : undefined
    const queued = pending?.priority ?? []
    onlyTargets &&= pending?.onlyTargets !== false
    const order = [...new Set([...(priority ?? []), ...queued])].slice(0, 100)
    const batches = metadataBatches(conversation, order, onlyTargets)
    if (!batches.length) return
    this.pending = { threadId, batches, sqliteHome, priority: order, onlyTargets }
    if (this.running || this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.run()
    }, 80)
  }

  private async run() {
    const next = this.pending
    if (!next) return
    this.pending = undefined
    const controller = new AbortController()
    this.running = controller
    this.status = 'Recovering historical metadata…'
    this.changed()
    let recovery: ModeRecovery | undefined
    try {
      const { threadId, batches, sqliteHome, onlyTargets } = next
      const targets = new Map(batches.flat().map(target => [target.id, JSON.stringify(target.items)]))
      const missing = batches.map(batch => batch.filter(target => this.cachedTargets.get(target.id) !== targets.get(target.id)))
        .filter(batch => batch.length)
      const previous = this.snapshot
      if (onlyTargets && !missing.length) {
        this.status = previous?.incompleteLineage ? 'Some inherited history could not be read.' : ''
        this.changed()
        return
      }
      let covered = missing.length ? missing : batches
      let result = await recoverMetadata(this.client, this.codexHome, sqliteHome, threadId, covered,
        controller.signal, this.command)
      controller.signal.throwIfAborted()
      if (previous && onlyTargets) {
        // The saved Turn IDs verified by reconciliation remain valid across an append.
        const recovered = new Set(missing.flat().map(target => target.id))
        for (const [turnId, turn] of previous.turns) {
          if (!recovered.has(turnId)) result.turns.set(turnId, turn)
        }
      } else if (previous && missing.length) {
        if (previous.source === result.source) {
          for (const [turnId, turn] of previous.turns) {
            if (!result.turns.has(turnId) && this.cachedTargets.get(turnId) === targets.get(turnId)
              && targets.has(turnId)) result.turns.set(turnId, turn)
          }
        } else if (missing.flat().length < targets.size) {
          this.snapshot = undefined
          this.cachedTargets.clear()
          this.changed()
          covered = batches
          result = await recoverMetadata(this.client, this.codexHome, sqliteHome, threadId, covered,
            controller.signal, this.command)
        }
      }
      if (!controller.signal.aborted) {
        this.snapshot = result
        this.cachedTargets = onlyTargets
          ? new Map([...this.cachedTargets, ...targets]) : targets
        this.status = result.incompleteLineage ? 'Some inherited history could not be read.' : ''
        recovery = { threadId, inProgress: false, modes: new Map(covered.flat().map(({ id }) => [id, result.turns.get(id)?.mode])) }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (!next.onlyTargets) {
          this.snapshot = undefined
          this.cachedTargets.clear()
        }
        this.status = error instanceof SyntaxError ? 'App Server returned invalid historical metadata.'
          : error instanceof Error ? error.message : 'Historical metadata is unavailable.'
      }
    } finally {
      this.running = undefined
      if (!controller.signal.aborted) this.changed(recovery)
      void this.run()
    }
  }
}
