import type { ThreadGoal } from '../protocol/generated/v2/ThreadGoal.ts'
import type { ThreadTokenUsage } from '../protocol/generated/v2/ThreadTokenUsage.ts'
import type { runConfiguration } from '../codex/run-configuration.ts'
import type { ProviderError } from '../codex/providers.ts'
import type { EffectiveSettings } from './composer.ts'
import type { FileUpdateChange } from '../protocol/generated/v2/FileUpdateChange.ts'
import type { ThreadItemEntry } from '../protocol/generated/v2/ThreadItemEntry.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import type { ThreadStatus } from '../protocol/generated/v2/ThreadStatus.ts'
import type { ThreadActiveFlag } from '../protocol/generated/v2/ThreadActiveFlag.ts'
import type { Turn } from '../protocol/generated/v2/Turn.ts'
import { structuredTurnErrorMessage } from '../codex/turn-errors.ts'
import type { TurnPlanUpdatedNotification } from '../protocol/generated/v2/TurnPlanUpdatedNotification.ts'

export type ItemView = {
  id: string
  item?: ThreadItem
  stream?: 'agentMessage' | 'commandExecution' | 'plan' | 'reasoning' | 'fileChange'
  delta: string
  outputOmitted?: boolean
  outputDeferred?: boolean
  outputRead?: ReadStatus
  fetchedOutput?: boolean
  summaryDeltas?: Map<number, string>
  changes?: FileUpdateChange[]
  live: boolean
  completed: boolean
  startedAtMs?: number
  completedAtMs?: number
}

type ReadStatus = 'loading' | 'error'

function withItemTimes(item: ThreadItem, startedAtMs = item.startedAtMs, completedAtMs = item.completedAtMs): ThreadItem {
  if (item.startedAtMs === startedAtMs && item.completedAtMs === completedAtMs) return item
  return { ...item, startedAtMs, completedAtMs }
}

export type HistoryPage = { cursor: string | null }

export type TurnView = {
  modelRerouted?: boolean
  id: string
  status: Turn['status']
  rootTurnId?: string
  reviewRoot?: boolean
  error: string | null
  started: boolean
  observed: boolean
  terminalEventObserved?: boolean
  failed?: boolean
  items: Map<string, ItemView>
  itemOrderConfirmed?: boolean
  savedHistory?: { page: HistoryPage; status: Turn['status'] }
  itemsRead?: ReadStatus | 'queued' | 'loaded'
  plan?: TurnPlanUpdatedNotification
}

export function isTerminalTurn(status: TurnView['status']) {
  return status === 'completed' || status === 'interrupted' || status === 'failed'
}

export type Compaction = {
  status: 'submitting' | 'accepted' | 'completed' | 'ended' | 'unsupported' | 'rejected' | 'unconfirmed'
  awaitingReply: boolean
  turnId?: string
}

export type GoalState = {
  value?: ThreadGoal | null
  read: 'unread' | 'loading' | 'ready' | 'unsupported' | 'error'
  revision: number
  mutation?: 'pending' | 'unconfirmed'
  feedback?: string
}

export class Conversation {
  readonly turns = new Map<string, TurnView>()
  private readonly failedReads = new Set<string>()
  private readonly retainedOutputs = new Map<string, Map<string, ThreadItem | null>>()
  cursor: string | null = null
  ready = false
  historyLoaded = false
  loading = false
  serverActive = false
  acceptsInput = true
  statusRevision = 0
  resumingRequests = false
  restoredRequestFlags?: ThreadActiveFlag[]
  readonly goal: GoalState = { read: 'unread', revision: 0 }
  tokenUsage?: ThreadTokenUsage
  reviewStatus?: 'submitting' | 'unsupported' | 'rejected' | 'unconfirmed'
  compaction?: Compaction
  get compacting() {
    const compact = this.compaction
    return !!compact && (compact.awaitingReply || ['accepted', 'unconfirmed'].includes(compact.status))
  }

  runConfiguration?: ReturnType<typeof runConfiguration>
  executionRevision = 0
  execution: EffectiveSettings = {}
  providerError?: ProviderError
  fastModeEnabled?: boolean
  steerUnconfirmed = false
  status?: ThreadStatus

  retainHistoryReads(previous: Conversation) {
    for (const id of previous.failedReads) this.failedReads.add(id)
    for (const [id, outputs] of previous.retainedOutputs) this.retainedOutputs.set(id, new Map(outputs))
    for (const turn of previous.turns.values()) {
      if (turn.itemsRead === 'error' || turn.itemsRead === 'loading' || turn.itemsRead === 'queued') {
        this.failedReads.add(turn.id)
      }
      for (const view of turn.items.values()) {
        if (!view.fetchedOutput && !view.outputRead) continue
        let outputs = this.retainedOutputs.get(turn.id)
        if (!outputs) this.retainedOutputs.set(turn.id, outputs = new Map())
        outputs.set(view.id, view.fetchedOutput ? view.item! : null)
      }
    }
  }

  get running(): TurnView | undefined {
    let running: TurnView | undefined
    for (const turn of this.turns.values()) {
      if (turn.status !== 'inProgress') continue
      if (turn.reviewRoot && running?.rootTurnId === turn.id) continue
      running = turn
    }
    return running
  }

  getOrCreateTurn(id: string): TurnView {
    let turn = this.turns.get(id)
    if (!turn) {
      turn = {
        id, status: 'inProgress', error: null, started: false, observed: false, items: new Map(),
      }
      this.turns.set(id, turn)
    }
    return turn
  }

  updateTurn(snapshot: Turn, source: 'ack' | 'event' | 'history' = 'ack') {
    const turn = this.getOrCreateTurn(snapshot.id)
    const terminal = snapshot.status !== 'inProgress'
    turn.rootTurnId = snapshot.rootTurnId ?? turn.rootTurnId
    turn.started ||= source !== 'ack'
    turn.observed ||= source !== 'history'
    // A delayed turn/start reply may still say inProgress after turn/completed.
    if (turn.status === 'inProgress'
      || (source === 'event' && terminal && !turn.terminalEventObserved)) {
      turn.status = snapshot.status
      if (snapshot.error) {
        turn.failed = true
        turn.error = structuredTurnErrorMessage(snapshot.error.codexErrorInfo) ?? turn.error
      }
    }
    turn.terminalEventObserved ||= source === 'event' && terminal
    const full = snapshot.itemsView === 'full' && (terminal || turn.status === 'inProgress')
    const knownItemCount = turn.items.size
    const ordered = new Map<string, ItemView>()
    for (const item of snapshot.items) {
      const view = turn.items.get(item.id) ?? newItem(item.id)
      const previous = view.item?.type === item.type ? view.item : undefined
      const preserveLive = source === 'history' && !full && view.live
      if (!preserveLive && (!view.completed || (full && view.outputDeferred)
        || (source === 'event' && terminal && !view.live))) {
        const finished = item.completedAtMs != null || (terminal && (source === 'event' || full || !view.live))
        if (finished || !view.live || !view.item || (view.stream && view.stream !== item.type)) {
          if (finished || (view.stream && view.stream !== item.type)) clearStream(view)
          if (!previous) view.startedAtMs = view.completedAtMs = undefined
          view.item = item
          if (full) {
            view.outputDeferred = undefined
            view.outputRead = undefined
          }
        }
        if (finished) view.completed = true
      }
      if (view.item?.type === item.type) {
        view.item = withItemTimes(view.item, item.startedAtMs ?? previous?.startedAtMs,
          item.completedAtMs ?? previous?.completedAtMs)
      }
      turn.items.set(item.id, view)
      ordered.set(item.id, view)
    }

    // A completion can omit known items even when it is marked full.
    if (terminal && full && ordered.size === turn.items.size) {
      turn.items = ordered
      turn.itemOrderConfirmed = true
      turn.itemsRead = undefined
    } else if (terminal && (source === 'event' || turn.items.size !== knownItemCount)) {
      turn.itemOrderConfirmed = undefined
    } else if (!terminal && turn.status === 'inProgress' && (full || (!turn.itemOrderConfirmed && !turn.savedHistory))) {
      // A running snapshot can supply earlier history while later items are streaming.
      for (const [id, item] of turn.items) if (!ordered.has(id)) ordered.set(id, item)
      turn.items = ordered
    }
    return turn
  }

  mergeSavedItems(turn: TurnView, entries: ThreadItemEntry[], status: Turn['status']) {
    if (!turn.itemOrderConfirmed) {
      const ids = new Set(entries.map(entry => entry.item.id))
      for (const view of turn.items.values()) {
        if (!view.live && !ids.has(view.id)) throw new Error('The saved item order changed. Retry loading these items.')
      }
    }
    const ordered = new Map<string, ItemView>()
    for (const { item, outputDeferred, startedAtMs, completedAtMs } of entries) {
      const view = turn.items.get(item.id) ?? newItem(item.id)
      const previous = view.item?.type === item.type ? view.item : undefined
      if (!view.live && (!turn.itemOrderConfirmed || !view.item || (view.outputDeferred && !outputDeferred))) {
        const retained = view.fetchedOutput ? view.item : this.retainedOutputs.get(turn.id)?.get(item.id)
        if (!previous) view.startedAtMs = view.completedAtMs = undefined
        view.item = item
        view.completed ||= completedAtMs != null || item.completedAtMs != null || status !== 'inProgress'
        view.outputDeferred = outputDeferred || undefined
        if (outputDeferred && retained?.type === item.type) {
          view.item = retained
          view.fetchedOutput = true
          view.outputDeferred = undefined
        }
        if (!view.outputDeferred) view.outputRead = undefined
        else if (retained === null) view.outputRead = 'error'
      }
      if (view.item?.type === item.type) {
        view.item = withItemTimes(view.item, startedAtMs ?? item.startedAtMs ?? previous?.startedAtMs,
          completedAtMs ?? item.completedAtMs ?? previous?.completedAtMs)
      }
      ordered.set(item.id, view)
      if (turn.itemOrderConfirmed) turn.items.set(item.id, view)
    }
    if (!turn.itemOrderConfirmed) {
      for (const [id, view] of turn.items) if (!ordered.has(id)) ordered.set(id, view)
      turn.items = ordered
    }
    if (!turn.itemOrderConfirmed && status !== 'inProgress') {
      turn.itemOrderConfirmed = true
    }
    turn.itemsRead = 'loaded'
    this.retainedOutputs.delete(turn.id)
    this.failedReads.delete(turn.id)
  }

  mergePage(newestFirst: Turn[], initial = false, page?: HistoryPage) {
    const currentIds = [...this.turns.keys()]
    const current = new Set(currentIds)
    const olderIds = [...newestFirst].reverse().map(snapshot => {
      const turn = this.updateTurn(snapshot, 'history')
      if (page && snapshot.itemsView === 'summary') {
        if (turn.savedHistory?.status === 'inProgress' && turn.status !== 'inProgress' && turn.itemsRead === 'loaded') {
          turn.itemsRead = undefined
        }
        turn.savedHistory = { page, status: turn.status }
        if (!turn.itemOrderConfirmed && this.failedReads.has(turn.id)) turn.itemsRead ??= 'error'
      }
      return turn.id
    })
    const newOlderIds = initial ? olderIds : olderIds.filter(id => !current.has(id))
    const order = new Set([...newOlderIds, ...currentIds])
    const sorted = [...order].map(id => [id, this.turns.get(id)!] as const)
    this.turns.clear()
    for (const [id, turn] of sorted) this.turns.set(id, turn)
  }

  refreshHistory(page: Turn[], cursor: string | null) {
    const pageIds = new Set(page.map(turn => turn.id))
    for (const [id, turn] of this.turns) {
      if (!turn.observed && !pageIds.has(id)) this.turns.delete(id)
    }
    this.mergePage(page, true, { cursor: null })
    this.cursor = cursor
    this.historyLoaded = true
  }

  item(turnId: string, itemId: string): ItemView {
    const turn = this.getOrCreateTurn(turnId)
    turn.started = true
    turn.observed = true
    let view = turn.items.get(itemId)
    if (!view) {
      view = newItem(itemId)
      turn.items.set(itemId, view)
    }
    return view
  }

  updateItem(turnId: string, item: ThreadItem, completed: boolean, timestamp?: number) {
    const view = this.item(turnId, item.id)
    if (item.type === 'enteredReviewMode' || item.type === 'exitedReviewMode') {
      this.getOrCreateTurn(turnId).reviewRoot = true
    }
    if (completed || !view.completed) {
      const previous = view.item?.type === item.type ? view.item : undefined
      if (!previous) view.startedAtMs = view.completedAtMs = undefined
      if (completed || (view.stream && view.stream !== item.type)) clearStream(view)
      view.item = withItemTimes(item, item.startedAtMs ?? previous?.startedAtMs, item.completedAtMs ?? previous?.completedAtMs)
      view.live = true
      view.outputDeferred = undefined
      view.outputRead = undefined
      view.fetchedOutput = undefined
      view.completed = completed
    }
    if (view.item?.type === item.type) {
      if (completed) view.completedAtMs ??= timestamp
      else view.startedAtMs ??= timestamp
    }
  }

  append(turnId: string, itemId: string, stream: 'agentMessage' | 'commandExecution' | 'plan', text: string) {
    const view = this.streamingItem(turnId, itemId, stream)
    if (!view) return false
    const delta = view.delta + text
    if (stream === 'commandExecution' && delta.length > commandOutputLimit) {
      view.delta = delta.slice(-commandOutputLimit)
      view.outputOmitted = true
    } else view.delta = delta
    return true
  }

  updateSummary(turnId: string, itemId: string, index: number, delta = '') {
    const view = this.streamingItem(turnId, itemId, 'reasoning')
    if (!view) return false
    const parts = view.summaryDeltas ??= new Map()
    parts.set(index, (parts.get(index) ?? '') + delta)
    return true
  }

  updatePatch(turnId: string, itemId: string, changes: FileUpdateChange[]) {
    const view = this.streamingItem(turnId, itemId, 'fileChange')
    if (!view) return false
    view.changes = changes
    return true
  }

  updatePlan(plan: TurnPlanUpdatedNotification) {
    const turn = this.getOrCreateTurn(plan.turnId)
    if (turn.status !== 'inProgress') return false
    turn.observed = true
    turn.plan = plan
    return true
  }

  private streamingItem(turnId: string, itemId: string, stream: NonNullable<ItemView['stream']>) {
    const turn = this.turns.get(turnId)
    const existing = turn?.items.get(itemId)
    const type = existing?.item?.type ?? existing?.stream
    if (existing?.completed || (type && type !== stream) || (!existing && turn && turn.status !== 'inProgress')) return
    const view = this.item(turnId, itemId)
    view.live = true
    view.stream = stream
    return view
  }
}

export const commandOutputLimit = 64 * 1024

function clearStream(view: ItemView) {
  view.stream = undefined
  view.delta = ''
  view.changes = undefined
  view.summaryDeltas = undefined
  view.outputOmitted = undefined
}

function newItem(id: string): ItemView {
  return { id, delta: '', completed: false, live: false }
}
