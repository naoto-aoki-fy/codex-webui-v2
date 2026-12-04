import type { ThreadGoal } from '../protocol/generated/v2/ThreadGoal.ts'
import type { ThreadTokenUsage } from '../protocol/generated/v2/ThreadTokenUsage.ts'
import type { runConfiguration } from '../codex/run-configuration.ts'
import type { ProviderError } from '../codex/providers.ts'
import type { EffectiveSettings } from './composer.ts'
import type { TurnMode } from '../history/metadata.ts'
import type { FileUpdateChange } from '../protocol/generated/v2/FileUpdateChange.ts'
import type { ThreadItemEntry } from '../protocol/generated/v2/ThreadItemEntry.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import type { ThreadStatus } from '../protocol/generated/v2/ThreadStatus.ts'
import type { ThreadActiveFlag } from '../protocol/generated/v2/ThreadActiveFlag.ts'
import type { TurnsPage } from '../protocol/generated/v2/TurnsPage.ts'
import type { Turn } from '../protocol/generated/v2/Turn.ts'
import { structuredTurnErrorMessage } from '../codex/turn-errors.ts'
import type { TurnPlanUpdatedNotification } from '../protocol/generated/v2/TurnPlanUpdatedNotification.ts'
import { withSubagentTargets } from './subagents.ts'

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
  retainedPartial?: boolean
  completed: boolean
  startedAtMs?: number
  completedAtMs?: number
}

type ReadStatus = 'loading' | 'error'

function withItemTimes(item: ThreadItem, startedAtMs = item.startedAtMs, completedAtMs = item.completedAtMs): ThreadItem {
  if (item.startedAtMs === startedAtMs && item.completedAtMs === completedAtMs) return item
  return { ...item, startedAtMs, completedAtMs }
}

export type HistoryPage = { cursor: string | null; sortDirection?: 'asc' | 'desc'; reconnect?: true }

export type TurnView = {
  modelRerouted?: boolean
  mode?: EffectiveSettings['mode']
  submittedMode?: EffectiveSettings['mode']
  provisionalPlanRejected?: boolean
  rolloutMode?: TurnMode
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
  savedItemAnchor?: string
  savedStatus?: Turn['status']
  reconnectItems?: boolean
  verifyCompletedItems?: boolean
  savedHistory?: { page: HistoryPage; index?: number; status: Turn['status'] }
  itemsRead?: ReadStatus | 'queued' | 'loaded'
  plan?: TurnPlanUpdatedNotification
}

export function isTerminalTurn(status: TurnView['status']) {
  return status === 'completed' || status === 'interrupted' || status === 'failed'
}

function isResponseFragment(type: string | undefined) {
  return type === 'agentMessage' || type === 'reasoning'
}

function unfinishedResponse(view: ItemView) {
  return !view.completed && (view.live || view.retainedPartial) && isResponseFragment(view.item?.type ?? view.stream)
}

function finalAnswer(view?: ItemView) {
  return view?.completed && view.item?.type === 'agentMessage' && view.item.phase === 'final_answer'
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
  latestHistory?: { id?: string; cursor: string | null }
  reconnectingHistory = false
  reconnectMetadataRefresh = false
  rewindRevision = 0
  ready = false
  historyLoaded = false
  loading = false
  serverActive = false
  acceptsInput = true
  statusRevision = 0
  activityRevision = 0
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

  retainDisplayedHistory(previous: Conversation) {
    this.historyLoaded = true
    this.latestHistory = previous.latestHistory
    this.cursor = previous.cursor
    this.reconnectingHistory = true
    this.reconnectMetadataRefresh = previous.reconnectMetadataRefresh
    this.rewindRevision = previous.rewindRevision
    const retiredReads = new Map<string, string[]>()
    for (const [id, turn] of previous.turns) {
      const interrupted = [...turn.items.values()].filter(view => view.outputRead === 'loading').map(view => view.id)
      const pending = turn.itemsRead === 'loading' || turn.itemsRead === 'queued'
      if (pending || interrupted.length) retiredReads.set(id, interrupted)
      const items = new Map([...turn.items].map(([itemId, view]) => [itemId, {
        ...view, live: false, retainedPartial: !view.completed,
        outputRead: view.outputRead === 'loading' ? 'error' as const : view.outputRead,
      }]))
      const reconnectItems = turn.reconnectItems || !turn.savedStatus || turn.savedStatus === 'inProgress'
        || !isTerminalTurn(turn.status) || [...items.values()].some(item => item.retainedPartial)
      this.turns.set(id, {
        ...turn, mode: undefined, items, reconnectItems, savedHistory: turn.savedHistory && { ...turn.savedHistory }, observed: false, started: false, terminalEventObserved: false,
        itemsRead: pending ? 'error' : turn.itemsRead,
      })
    }
    return retiredReads
  }

  retireHistorySource() {
    this.reconnectMetadataRefresh = true
    const modeTurns = new Set<string>()
    for (const turn of this.turns.values()) {
      if (turn.rolloutMode !== undefined || turn.submittedMode !== undefined || turn.provisionalPlanRejected) {
        modeTurns.add(turn.id)
      }
      turn.rolloutMode = undefined
      turn.submittedMode = undefined
      turn.provisionalPlanRejected = undefined
    }
    return modeTurns
  }

  saveLatestHistory(page: TurnsPage) {
    const newest = page.data[0]
    this.latestHistory = page.backwardsCursor === undefined ? undefined
      : { id: newest?.id, cursor: page.backwardsCursor }
  }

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
      if (turn.status !== 'inProgress' || (this.reconnectingHistory && !turn.started)) continue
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
      const preserveLive = source === 'history' && (view.retainedPartial || (!full && view.live))
      if (!preserveLive && (!view.completed || (full && view.outputDeferred)
        || (source === 'event' && terminal && !view.live))) {
        const finished = item.completedAtMs != null || (terminal && (source === 'event' || full || !view.live))
        if (finished || !view.live || !view.item || (view.stream && view.stream !== item.type)) {
          if (finished || (view.stream && view.stream !== item.type)) clearStream(view)
          if (!previous) view.startedAtMs = view.completedAtMs = undefined
          view.item = withSubagentTargets(item, previous)
          if (full) {
            view.outputDeferred = undefined
            view.outputRead = undefined
          }
        }
        if (finished) {
          view.completed = true
          view.retainedPartial = undefined
          if (source === 'event') view.live = true
        }
      }
      if (!preserveLive && view.item?.type === item.type) {
        view.item = withItemTimes(view.item, item.startedAtMs ?? previous?.startedAtMs,
          item.completedAtMs ?? previous?.completedAtMs)
      }
      turn.items.set(item.id, view)
      ordered.set(item.id, view)
    }

    // A completion can omit known items even when it is marked full.
    if (source === 'event' && snapshot.status === 'completed' && turn.status === 'completed'
      && [...turn.items.values()].some(unfinishedResponse)) turn.verifyCompletedItems = true
    if (turn.verifyCompletedItems) {
      turn.itemOrderConfirmed = undefined
    } else if (terminal && full && ordered.size === turn.items.size) {
      turn.items = ordered
      turn.itemOrderConfirmed = true
      turn.itemsRead = undefined
    } else if (terminal && (turn.items.size !== knownItemCount || (source === 'event' && turn.savedStatus !== 'completed'))) {
      turn.itemOrderConfirmed = undefined
    } else if (!terminal && turn.status === 'inProgress' && (full || (!turn.itemOrderConfirmed && !turn.savedHistory))) {
      // A running snapshot can supply earlier history while later items are streaming.
      for (const [id, item] of turn.items) if (!ordered.has(id)) ordered.set(id, item)
      turn.items = ordered
    }
    return turn
  }

  mergeSavedItems(turn: TurnView, entries: ThreadItemEntry[], status: Turn['status'], reconnect?: { after?: string }, verifyCompletion = false) {
    if (verifyCompletion && (status !== 'completed' || turn.status !== 'completed')) {
      throw new Error('The requested turn was not complete in saved history.')
    }
    if (!verifyCompletion && !reconnect && !turn.itemOrderConfirmed && status !== 'inProgress') {
      const ids = new Set(entries.map(entry => entry.item.id))
      for (const view of turn.items.values()) {
        if (!view.live && !ids.has(view.id)) throw new Error('The saved item order changed. Retry loading these items.')
      }
    }
    const ordered = new Map<string, ItemView>()
    if (reconnect?.after) {
      for (const [id, view] of turn.items) {
        ordered.set(id, view)
        if (id === reconnect.after) break
      }
    }
    const prefixSize = ordered.size
    let anchor = reconnect?.after
    let continuous = true
    for (const { item, outputDeferred, startedAtMs, completedAtMs } of entries) {
      const finished = completedAtMs != null || item.completedAtMs != null || status !== 'inProgress'
      const view = turn.items.get(item.id) ?? newItem(item.id)
      const previous = view.item?.type === item.type ? view.item : undefined
      const finishFragment = verifyCompletion && unfinishedResponse(view)
      if (finishFragment || (!(view.live && (!reconnect || view.completed || !finished))
        && (reconnect || !turn.itemOrderConfirmed || !view.item || (view.outputDeferred && !outputDeferred)))) {
        const retained = view.fetchedOutput ? view.item : this.retainedOutputs.get(turn.id)?.get(item.id)
        if (!previous) view.startedAtMs = view.completedAtMs = undefined
        if (reconnect || finishFragment) clearStream(view)
        view.item = withSubagentTargets(item, previous)
        view.completed = (reconnect ? false : view.completed) || finished
        if (reconnect || finishFragment) view.retainedPartial = !finished || undefined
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
      // A stored completion cannot anchor a body that still shows an unfinished live stream.
      continuous &&= finished && view.completed
      if (continuous) anchor = item.id
      ordered.set(item.id, view)
      if (turn.itemOrderConfirmed) turn.items.set(item.id, view)
    }
    if (verifyCompletion || reconnect || !turn.itemOrderConfirmed) {
      const last = entries.at(-1)?.item.id
      const trailing = verifyCompletion && last !== undefined ? ordered.get(last) : undefined
      const answer = finalAnswer(trailing) ? trailing : undefined
      // Keep event-only completions before the saved final answer.
      if (answer) ordered.delete(answer.id)
      for (const [id, view] of turn.items) {
        if (id === answer?.id || (verifyCompletion && unfinishedResponse(view))) continue
        if (!ordered.has(id) && (!reconnect || view.live || status === 'inProgress')) ordered.set(id, view)
      }
      if (answer) ordered.set(answer.id, answer)
      turn.items = ordered
    }
    turn.savedItemAnchor = anchor
    if (reconnect) turn.itemOrderConfirmed = status !== 'inProgress' && ordered.size === entries.length + prefixSize
    else if (status !== 'inProgress') turn.itemOrderConfirmed = true
    if (verifyCompletion) {
      turn.verifyCompletedItems = undefined
      turn.reconnectItems = false
      turn.savedStatus = status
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
      turn.savedStatus = snapshot.status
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
    const turn = this.turns.get(turnId)
    const known = turn?.items.has(item.id)
    if (!completed && !known && turn?.status === 'completed' && isResponseFragment(item.type)) return false
    const last = completed && !known && turn?.status === 'completed' ? [...turn.items.values()].at(-1) : undefined
    const view = this.item(turnId, item.id)
    if (item.type === 'enteredReviewMode' || item.type === 'exitedReviewMode') {
      this.getOrCreateTurn(turnId).reviewRoot = true
    }
    if (completed || (!view.completed && !view.retainedPartial)) {
      const previous = view.item?.type === item.type ? view.item : undefined
      if (!previous) view.startedAtMs = view.completedAtMs = undefined
      if (completed || (view.stream && view.stream !== item.type)) clearStream(view)
      if (completed) view.retainedPartial = undefined
      view.item = withItemTimes(withSubagentTargets(item, previous),
        item.startedAtMs ?? previous?.startedAtMs, item.completedAtMs ?? previous?.completedAtMs)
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
    if (turn && last && finalAnswer(last) && !finalAnswer(view)) {
      turn.items.delete(last.id)
      turn.items.set(last.id, last)
    }
    return true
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
    if (existing?.completed || existing?.retainedPartial || (type && type !== stream) || (!existing && turn && turn.status !== 'inProgress')) return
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
