import { recoverMetadata, type Snapshot, type Target } from './metadata.ts'
import type { CodexClient } from '../codex/client.ts'
import type { Conversation } from '../state/conversation.ts'

const encoder = new TextEncoder()

export function metadataBatches(conversation: Conversation, priority: readonly string[] = []) {
  const batches: Target[][] = []
  let batch: Target[] = []
  let count = 0
  for (const id of new Set([...priority, ...[...conversation.turns.keys()].reverse()])) {
    const turn = conversation.turns.get(id)
    if (!turn || turn.status === 'inProgress') continue
    const items: Target['items'] = Object.create(null)
    let size = 0
    for (const [id, item] of turn.items) {
      if ((item.item?.type === 'userMessage' || item.item?.type === 'agentMessage') && encoder.encode(id).length <= 256) {
        items[id] = item.item.type
        size++
      }
    }
    if (!size || size > 160 || encoder.encode(turn.id).length > 256) continue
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

/** One asynchronous metadata worker per RPC connection. */
export class HistoryLoading {
  snapshot?: Snapshot
  status = ''
  private cachedTargets = new Map<string, string>()
  private pending?: { threadId: string; batches: Target[][]; sqliteHome: string; priority: string[] }
  private running?: AbortController
  private timer?: ReturnType<typeof setTimeout>

  get loading() { return !!this.running && !this.running.signal.aborted }

  constructor(private readonly client: CodexClient, private readonly codexHome: string, private readonly changed: () => void) {}

  clear() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.pending = undefined
    this.running?.abort()
    this.snapshot = undefined
    this.cachedTargets.clear()
    this.status = ''
  }

  request(threadId: string, conversation: Conversation, sqliteHome: string, priority?: readonly string[]) {
    const queued = this.pending?.threadId === threadId ? this.pending.priority : []
    const order = [...new Set([...(priority ?? []), ...queued])].slice(0, 100)
    const batches = metadataBatches(conversation, order)
    if (!batches.length) return
    this.pending = { threadId, batches, sqliteHome, priority: order }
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
    try {
      const { threadId, batches, sqliteHome } = next
      const targets = new Map(batches.flat().map(target => [target.id, JSON.stringify(target.items)]))
      const missing = batches.map(batch => batch.filter(target => this.cachedTargets.get(target.id) !== targets.get(target.id)))
        .filter(batch => batch.length)
      const previous = this.snapshot
      let result = await recoverMetadata(this.client, this.codexHome, sqliteHome, threadId,
        missing.length ? missing : batches, controller.signal)
      controller.signal.throwIfAborted()
      if (previous && missing.length) {
        if (previous.source === result.source) {
          for (const [turnId, turn] of previous.turns) {
            if (!result.turns.has(turnId) && this.cachedTargets.get(turnId) === targets.get(turnId)
              && targets.has(turnId)) result.turns.set(turnId, turn)
          }
        } else if (missing.flat().length < targets.size) {
          this.snapshot = undefined
          this.cachedTargets.clear()
          this.changed()
          result = await recoverMetadata(this.client, this.codexHome, sqliteHome, threadId, batches, controller.signal)
        }
      }
      if (!controller.signal.aborted) {
        this.snapshot = result
        this.cachedTargets = targets
        this.status = result.incompleteLineage ? 'Some inherited history could not be read.' : ''
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.snapshot = undefined
        this.cachedTargets.clear()
        this.status = error instanceof SyntaxError ? 'App Server returned invalid historical metadata.'
          : error instanceof Error ? error.message : 'Historical metadata is unavailable.'
      }
    } finally {
      this.running = undefined
      if (!controller.signal.aborted) this.changed()
      void this.run()
    }
  }
}
