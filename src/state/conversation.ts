import type { EffectiveSettings } from './composer.ts'
import type { FileUpdateChange } from '../protocol/generated/v2/FileUpdateChange.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import type { ThreadStatus } from '../protocol/generated/v2/ThreadStatus.ts'
import type { Turn } from '../protocol/generated/v2/Turn.ts'
import type { TurnError } from '../protocol/generated/v2/TurnError.ts'
import type { TurnPlanUpdatedNotification } from '../protocol/generated/v2/TurnPlanUpdatedNotification.ts'

export type ItemView = {
  id: string
  item?: ThreadItem
  stream?: 'agentMessage' | 'commandExecution' | 'plan' | 'reasoning' | 'fileChange'
  delta: string
  outputOmitted?: boolean
  summaryDeltas?: Map<number, string>
  changes?: FileUpdateChange[]
  live: boolean
  completed: boolean
}

export type TurnView = {
  id: string
  status: Turn['status']
  error: TurnError | null
  started: boolean
  observed: boolean
  terminalEventObserved?: boolean
  failed?: boolean
  items: Map<string, ItemView>
  itemsView?: Turn['itemsView']
  plan?: TurnPlanUpdatedNotification
}

// The native cutoff retains the entire turn. Offer it only when its last
// item is a final assistant response and the server supplied the full turn.
export function finalForkResponse(turn: TurnView) {
  if (turn.status !== 'completed' || turn.itemsView !== 'full') return
  let last: ItemView | undefined
  for (const view of turn.items.values()) last = view
  if (last?.completed && last.item?.type === 'agentMessage' && last.item.phase === 'final_answer') {
    return last.id
  }
}

export class Conversation {
  readonly turns = new Map<string, TurnView>()
  cursor: string | null = null
  ready = false
  historyLoaded = false
  loading = false
  serverActive = false
  acceptsInput = true
  statusRevision = 0
  executionRevision = 0
  execution: EffectiveSettings = {}
  fastModeEnabled?: boolean
  steerUnconfirmed = false
  status?: ThreadStatus

  get running(): TurnView | undefined {
    let running: TurnView | undefined
    for (const turn of this.turns.values()) if (turn.status === 'inProgress') running = turn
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
    if (snapshot.itemsView === 'full') turn.itemsView = 'full'
    turn.started ||= source !== 'ack'
    turn.observed ||= source !== 'history'
    // A delayed turn/start reply may still say inProgress after turn/completed.
    if (turn.status === 'inProgress'
      || (source === 'event' && snapshot.status !== 'inProgress' && !turn.terminalEventObserved)) {
      turn.status = snapshot.status
      turn.error = snapshot.error ?? turn.error
    }
    turn.terminalEventObserved ||= source === 'event' && snapshot.status !== 'inProgress'
    // Pages can supply missing earlier items while later ones are already streaming.
    const ordered = new Map<string, ItemView>()
    for (const item of snapshot.items) {
      const existing = turn.items.get(item.id)
      const view = existing ?? newItem(item.id)
      if (!view.completed || (source === 'event' && snapshot.status !== 'inProgress' && !view.live)) {
        const finished = item.completedAtMs != null || (snapshot.status !== 'inProgress'
          && (source === 'event' || snapshot.itemsView === 'full' || !view.live))
        if (finished || !view.live || !view.item) {
          if (finished || (view.stream && view.stream !== item.type)) clearStream(view)
          view.item = item
        }
        if (finished) view.completed = true
      }
      ordered.set(item.id, view)
    }
    for (const [id, item] of turn.items) if (!ordered.has(id)) ordered.set(id, item)
    turn.items = ordered
    return turn
  }

  mergePage(newestFirst: Turn[], initial = false) {
    const currentIds = [...this.turns.keys()]
    const current = new Set(currentIds)
    const olderIds = [...newestFirst].reverse().map(turn => this.updateTurn(turn, 'history').id)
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
    this.mergePage(page, true)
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

  updateItem(turnId: string, item: ThreadItem, completed: boolean) {
    const view = this.item(turnId, item.id)
    if (completed || !view.completed) {
      if (completed || (view.stream && view.stream !== item.type)) clearStream(view)
      view.item = item
      view.live = true
      view.completed = completed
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
