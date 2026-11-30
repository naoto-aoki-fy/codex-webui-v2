import type { Snapshot, TurnMetadata } from '../history/metadata.ts'
import type { Conversation, TurnView } from '../state/conversation.ts'
import { finalForkResponse } from '../state/conversation.ts'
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
  private readonly loading = element('p', 'execution-metadata')
  private readonly retry = element('button')
  private readonly fork = element('button', 'fork-response')
  private forkItem?: string
  private metadata?: TurnMetadata
  private conflict = false
  private singleResponse = false

  constructor(
    onFork: (trigger: HTMLButtonElement, itemId: string) => void,
    onRetry: () => void,
    private readonly loadOutput: (id: string) => void,
    private readonly inspectFile?: (path: string, trigger: HTMLButtonElement) => void,
  ) {
    this.plan.hidden = true
    this.loading.setAttribute('role', 'status')
    this.retry.type = 'button'
    this.retry.textContent = 'Retry saved items'
    this.retry.onclick = onRetry
    this.node.append(this.heading, this.error, this.plan, this.content, this.loading, this.retry)
    this.fork.type = 'button'
    this.fork.textContent = 'Fork from Here'
    this.fork.setAttribute('aria-haspopup', 'dialog')
    this.fork.onclick = () => { if (this.forkItem) onFork(this.fork, this.forkItem) }
  }

  dispose() {
    for (const item of this.items.values()) item.dispose()
  }

  updateHeader(turn: TurnView) {
    setText(this.heading, statuses[turn.status])
    this.error.hidden = !turn.error && !turn.failed
    if (!this.error.hidden) {
      setText(this.error, turn.error?.codexErrorInfo === 'unauthorized'
        ? 'App Server reported an authorization failure. Check provider access on the server.'
        : 'App Server reported an execution error.')
    }
    this.loading.hidden = turn.itemsRead !== 'loading' && turn.itemsRead !== 'queued' && turn.itemsRead !== 'error'
    setText(this.loading, turn.itemsRead === 'error' ? 'Could not load saved items.' : 'Loading saved items…')
    this.retry.hidden = turn.itemsRead !== 'error'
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
      view = new ItemElement(this.inspectFile, this.loadOutput)
      this.items.set(id, view)
      this.content.append(view.node)
    }
    view.update(item, this.metadata, this.conflict, this.singleResponse)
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

  updateMetadata(turn: TurnView, metadata: TurnMetadata | undefined, conflict: boolean) {
    this.metadata = metadata
    this.conflict = conflict
    this.singleResponse = !!metadata?.singleResponse && !!turn.itemOrderConfirmed
      && [...turn.items.values()].filter(item => item.item?.type === 'agentMessage').length === 1
    for (const [id, view] of this.items) {
      const item = turn.items.get(id)
      if (item) view.updateMetadata(item, metadata, conflict, this.singleResponse)
    }
  }

  updateFork(turn: TurnView, available: boolean) {
    const id = finalForkResponse(turn)
    if (this.forkItem !== id || (id && !this.fork.isConnected)) {
      this.fork.remove()
      this.forkItem = id
      if (id) this.items.get(id)?.node.append(this.fork)
    }
    this.fork.hidden = !available
  }
}

export class Timeline {
  private readonly turns = new Map<string, TurnElement>()

  private readonly visible = new Set<Element>()
  private readonly observer: IntersectionObserver

  private forksAvailable = false
  private snapshot?: Snapshot

  constructor(
    private readonly root: HTMLElement,
    private readonly scroll: HTMLElement,
    private readonly onFork: (trigger: HTMLButtonElement, turnId: string, itemId: string) => void,
    private readonly inspectFile: (path: string, trigger: HTMLButtonElement) => void,
    private readonly modelConflict: (ownerId: string | undefined, turnId: string) => boolean,
    onVisible: (ids: string[]) => void,
    private readonly retryItems: (turnId: string) => void,
    private readonly loadOutput: (turnId: string, itemId: string) => void,
  ) {
    this.observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!this.root.contains(entry.target)) continue
        if (entry.isIntersecting && entry.intersectionRect.height > 0) this.visible.add(entry.target)
        else this.visible.delete(entry.target)
      }
      onVisible([...this.root.children].reverse()
        .filter(node => this.visible.has(node)).map(node => (node as HTMLElement).dataset.turnId!))
    }, { root: scroll, threshold: [0, 0.00001] })
  }

  metadata(conversation: Conversation | undefined, snapshot?: Snapshot) {
    this.snapshot = snapshot
    for (const turn of conversation?.turns.values() ?? []) {
      const metadata = snapshot?.turns.get(turn.id)
      this.turns.get(turn.id)?.updateMetadata(turn, metadata, !!this.modelConflict?.(metadata?.ownerId, turn.id))
    }
  }

  setForkAvailable(available: boolean) {
    if (this.forksAvailable === available) return
    this.forksAvailable = available
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('.fork-response')) button.hidden = !available
  }

  reset() {
    for (const turn of this.turns.values()) turn.dispose()
    this.observer.disconnect()
    this.visible.clear()
    this.root.replaceChildren()
    this.turns.clear()
    this.snapshot = undefined
  }

  history(conversation: Conversation | undefined, keepPosition = false) {
    const previousHeight = this.scroll.scrollHeight
    const previousTop = this.scroll.scrollTop
    for (const [id, view] of this.turns) {
      if (!conversation?.turns.has(id)) {
        view.dispose()
        this.observer.unobserve(view.node)
        this.visible.delete(view.node)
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
      view.updateFork(turn, this.forksAvailable)
    }
    this.scroll.scrollTop = keepPosition
      ? previousTop + this.scroll.scrollHeight - previousHeight
      : this.scroll.scrollHeight
  }

  updateSavedItems(turn: TurnView, itemId?: string) {
    const { top, bottom } = this.scroll.getBoundingClientRect()
    const reading = this.root.querySelectorAll(
      '.markdown > *, .user-content > *, .turn-items > article:not([data-type="agentMessage"], [data-type="userMessage"])',
    )
    const anchor = Array.from(reading).find(node => {
      const rect = node.getBoundingClientRect()
      return rect.bottom > top && rect.top < bottom && rect.height > 0
    })
    const offset = anchor?.getBoundingClientRect().top
    const view = this.turn(turn)
    if (itemId === undefined) {
      view.update(turn)
      const metadata = this.snapshot?.turns.get(turn.id)
      view.updateMetadata(turn, metadata, !!this.modelConflict(metadata?.ownerId, turn.id))
    } else view.updateItem(turn, itemId)
    view.updateFork(turn, this.forksAvailable)
    if (anchor?.isConnected && offset !== undefined) this.scroll.scrollTop += anchor.getBoundingClientRect().top - offset
  }

  update(turn: TurnView, itemId?: string, follow = true) {
    const stickToBottom = follow && this.nearBottom()
    const view = this.turn(turn)
    if (itemId === undefined) view.update(turn)
    else view.updateItem(turn, itemId)
    view.updateFork(turn, this.forksAvailable)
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
      const id = turn.id
      view = new TurnElement((trigger, itemId) => this.onFork(trigger, id, itemId),
        () => this.retryItems(id), itemId => this.loadOutput(id, itemId), this.inspectFile)
      view.node.dataset.turnId = id
      view.updateHeader(turn)
      const metadata = this.snapshot?.turns.get(id)
      view.updateMetadata(turn, metadata, !!this.modelConflict?.(metadata?.ownerId, id))
      this.turns.set(turn.id, view)
      this.root.append(view.node)
      this.observer.observe(view.node)
    }
    return view
  }
}
