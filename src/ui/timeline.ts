import type { Conversation, TurnView } from '../state/conversation.ts'
import { element, ItemElement } from './items.ts'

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
  private readonly content = element('div', 'turn-items')
  private readonly items = new Map<string, ItemElement>()

  constructor() {
    this.node.append(this.heading, this.error, this.content)
  }

  updateHeader(turn: TurnView) {
    this.heading.textContent = statuses[turn.status]
    this.error.textContent = 'App Server reported an execution error.'
    this.error.hidden = !turn.error && !turn.failed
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
    for (const id of turn.items.keys()) {
      const node = this.updateItem(turn, id)
      if (node) this.content.append(node)
    }
  }
}

export class Timeline {
  private readonly turns = new Map<string, TurnElement>()

  constructor(private readonly root: HTMLElement, private readonly scroll: HTMLElement) {}

  reset() {
    this.root.replaceChildren()
    this.turns.clear()
  }

  history(conversation: Conversation | undefined, keepPosition = false) {
    const previousHeight = this.scroll.scrollHeight
    const previousTop = this.scroll.scrollTop
    for (const [id, view] of this.turns) {
      if (!conversation?.turns.has(id)) {
        view.node.remove()
        this.turns.delete(id)
      }
    }
    for (const turn of conversation?.turns.values() ?? []) {
      const view = this.turn(turn)
      view.update(turn)
      this.root.append(view.node)
    }
    this.scroll.scrollTop = keepPosition
      ? previousTop + this.scroll.scrollHeight - previousHeight
      : this.scroll.scrollHeight
  }

  update(turn: TurnView, itemId?: string, follow = true) {
    const stickToBottom = follow && this.scroll.scrollHeight - this.scroll.scrollTop - this.scroll.clientHeight < 80
    const view = this.turn(turn)
    if (itemId === undefined) view.update(turn)
    else view.updateItem(turn, itemId)
    if (stickToBottom) this.scroll.scrollTop = this.scroll.scrollHeight
  }

  stream(conversation: Conversation | undefined, items: Map<string, Set<string>>, follow: boolean) {
    const stickToBottom = follow && this.scroll.scrollHeight - this.scroll.scrollTop - this.scroll.clientHeight < 80
    for (const [turnId, ids] of items) {
      const turn = conversation?.turns.get(turnId)
      if (!turn) continue
      const view = this.turn(turn)
      for (const id of ids) view.updateItem(turn, id)
    }
    if (stickToBottom) this.scroll.scrollTop = this.scroll.scrollHeight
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
