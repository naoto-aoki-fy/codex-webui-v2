import type { FileUpdateChange } from '../protocol/generated/v2/FileUpdateChange.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import type { Turn } from '../protocol/generated/v2/Turn.ts'
import type { TurnError } from '../protocol/generated/v2/TurnError.ts'

export type ItemView = {
  id: string
  item?: ThreadItem
  stream?: 'agentMessage' | 'commandExecution'
  delta: string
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
  items: Map<string, ItemView>
}

export class Conversation {
  readonly turns = new Map<string, TurnView>()
  cursor: string | null = null
  ready = false
  historyLoaded = false
  loading = false
  serverActive = false
  acceptsInput = true
  statusObserved = false

  get running(): TurnView | undefined {
    return [...this.turns.values()].reverse().find(turn => turn.status === 'inProgress')
  }

  getOrCreateTurn(id: string): TurnView {
    let turn = this.turns.get(id)
    if (!turn) {
      turn = { id, status: 'inProgress', error: null, started: false, observed: false, items: new Map() }
      this.turns.set(id, turn)
    }
    return turn
  }

  updateTurn(snapshot: Turn, source: 'ack' | 'event' | 'history' = 'ack') {
    const turn = this.getOrCreateTurn(snapshot.id)
    turn.started ||= source !== 'ack'
    turn.observed ||= source !== 'history'
    // A delayed turn/start reply may still say inProgress after turn/completed.
    if (turn.status === 'inProgress') {
      turn.status = snapshot.status
      turn.error = snapshot.error ?? turn.error
    }
    // Pages can supply missing earlier items while later ones are already streaming.
    const ordered = new Map<string, ItemView>()
    for (const item of snapshot.items) {
      const existing = turn.items.get(item.id)
      const view = existing ?? newItem(item.id)
      if (!view.completed) {
        const finished = snapshot.status !== 'inProgress' || item.completedAtMs != null
        if (finished || !view.live || !view.item) view.item = item
        if (finished) {
          view.completed = true
          view.delta = ''
          view.changes = undefined
        }
      }
      ordered.set(item.id, view)
    }
    for (const [id, item] of turn.items) if (!ordered.has(id)) ordered.set(id, item)
    turn.items = ordered
    return turn
  }

  mergePage(newestFirst: Turn[]) {
    const olderIds = [...newestFirst].reverse().map(turn => this.updateTurn(turn, 'history').id)
    const order = new Set([...olderIds, ...this.turns.keys()])
    const sorted = [...order].map(id => [id, this.turns.get(id)!] as const)
    this.turns.clear()
    for (const [id, turn] of sorted) this.turns.set(id, turn)
  }

  refreshHistory(page: Turn[], cursor: string | null) {
    const pageIds = new Set(page.map(turn => turn.id))
    for (const [id, turn] of this.turns) {
      if (!turn.observed && !pageIds.has(id)) this.turns.delete(id)
    }
    this.mergePage(page)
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
      view.item = item
      view.live = true
      view.completed = completed
      if (completed) {
        view.delta = ''
        view.changes = undefined
      }
    }
  }

  append(turnId: string, itemId: string, stream: NonNullable<ItemView['stream']>, text: string) {
    const view = this.item(turnId, itemId)
    if (view.completed) return
    view.stream = stream
    view.live = true
    view.delta += text
  }

  updatePatch(turnId: string, itemId: string, changes: FileUpdateChange[]) {
    const view = this.item(turnId, itemId)
    if (view.completed) return
    view.live = true
    view.changes = changes
  }
}

function newItem(id: string): ItemView {
  return { id, delta: '', completed: false, live: false }
}
