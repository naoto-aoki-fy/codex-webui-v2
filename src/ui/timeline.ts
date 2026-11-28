import type { Conversation, TurnView } from '../state/conversation.ts'
import { element, executionPlan, ItemElement } from './items.ts'
import { setText } from './text-block.ts'

const statuses = {
  inProgress: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
}

class TurnElement {
  readonly node = element('section', 'turn')
  private readonly heading = element('h3')
  private readonly error = element('p', 'error')
  private readonly plan = element('section', 'item execution-plan')
  private lastPlan?: TurnView['plan']
  private readonly content = element('div', 'turn-items')
  private readonly items = new Map<string, ItemElement>()

  constructor() {
    this.plan.hidden = true
    this.error.textContent = 'App Server reported an execution error.'
    this.node.append(this.heading, this.error, this.plan, this.content)
  }

  dispose() {
    for (const item of this.items.values()) item.dispose()
  }

  updateHeader(turn: TurnView) {
    setText(this.heading, statuses[turn.status])
    this.error.hidden = !turn.error && !turn.failed
  }

  updatePlan(turn: TurnView) {
    if (turn.plan === this.lastPlan) return
    this.lastPlan = turn.plan
    this.plan.hidden = !turn.plan
    if (turn.plan) executionPlan(this.plan, turn.plan)
  }

  updateItem(turn: TurnView, id: string) {
    const item = turn.items.get(id)
    if (!item) return
    let view = this.items.get(id)
    if (!view) {
      view = new ItemElement()
      this.items.set(id, view)
      this.content.append(view.node)
    }
    view.update(item)
    return view.node
  }

  update(turn: TurnView) {
    this.updateHeader(turn)
    this.updatePlan(turn)
    let cursor = this.content.firstElementChild
    for (const id of turn.items.keys()) {
      const node = this.updateItem(turn, id)
      if (!node) continue
      if (node !== cursor) this.content.insertBefore(node, cursor)
      cursor = node.nextElementSibling
    }
  }
}

export class Timeline {
  private readonly turns = new Map<string, TurnElement>()

  constructor(private readonly root: HTMLElement, private readonly scroll: HTMLElement) {}

  reset() {
    for (const turn of this.turns.values()) turn.dispose()
    this.root.replaceChildren()
    this.turns.clear()
  }

  history(conversation: Conversation | undefined, keepPosition = false) {
    const previousHeight = this.scroll.scrollHeight
    const previousTop = this.scroll.scrollTop
    for (const [id, view] of this.turns) {
      if (!conversation?.turns.has(id)) {
        view.dispose()
        view.node.remove()
        this.turns.delete(id)
      }
    }
    let cursor = this.root.firstElementChild
    for (const turn of conversation?.turns.values() ?? []) {
      const view = this.turn(turn)
      view.update(turn)
      if (view.node !== cursor) this.root.insertBefore(view.node, cursor)
      cursor = view.node.nextElementSibling
    }
    this.scroll.scrollTop = keepPosition
      ? previousTop + this.scroll.scrollHeight - previousHeight
      : this.scroll.scrollHeight
  }

  update(turn: TurnView, itemId?: string, follow = true) {
    const stickToBottom = follow && this.nearBottom()
    const view = this.turn(turn)
    if (itemId === undefined) view.update(turn)
    else view.updateItem(turn, itemId)
    if (stickToBottom) this.scroll.scrollTop = this.scroll.scrollHeight
  }

  updatePlan(turn: TurnView, follow: boolean) {
    const stickToBottom = follow && this.nearBottom()
    this.turn(turn).updatePlan(turn)
    if (stickToBottom) this.scroll.scrollTop = this.scroll.scrollHeight
  }

  stream(conversation: Conversation | undefined, items: Map<string, Set<string>>, follow: boolean) {
    const stickToBottom = follow && this.nearBottom()
    for (const [turnId, ids] of items) {
      const turn = conversation?.turns.get(turnId)
      if (!turn) continue
      const view = this.turn(turn)
      for (const id of ids) view.updateItem(turn, id)
    }
    if (stickToBottom) this.scroll.scrollTop = this.scroll.scrollHeight
  }

  private nearBottom() {
    return this.scroll.scrollHeight - this.scroll.scrollTop - this.scroll.clientHeight < 80
  }

  private turn(turn: TurnView) {
    let view = this.turns.get(turn.id)
    if (!view) {
      view = new TurnElement()
      view.updateHeader(turn)
      this.turns.set(turn.id, view)
      this.root.append(view.node)
    }
    return view
  }
}
