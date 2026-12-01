import type { InProgressMetadata, Snapshot, TurnMetadata } from '../history/metadata.ts'
import type { Conversation, TurnView } from '../state/conversation.ts'
import { finalForkResponse } from '../state/conversation.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import { element, executionPlan, ItemElement } from './items.ts'
import { setText } from './text-block.ts'
import type { ConversationFiles } from './conversation-file.ts'

const statuses = {
  inProgress: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
}

const operationTypes = new Set<ThreadItem['type'] | 'unknown'>([
  'commandExecution', 'fileChange', 'webSearch', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
  'functionCallOutput', 'subAgentActivity', 'imageView', 'imageGeneration', 'sleep', 'reasoning',
])

class OperationGroup {
  readonly node = element('details', 'item operation-group')
  readonly content = element('div', 'turn-items')
  private readonly heading = element('summary')

  constructor() {
    this.node.append(this.heading, this.content)
  }

  update(nodes: HTMLElement[]) {
    setText(this.heading, `${nodes.length} operations`)
    orderChildren(this.content, nodes)
  }
}

function orderChildren(parent: HTMLElement, nodes: HTMLElement[]) {
  let cursor = parent.firstElementChild
  for (const node of nodes) {
    if (node !== cursor) parent.insertBefore(node, cursor)
    cursor = node.nextElementSibling
  }
  while (cursor) {
    const next = cursor.nextElementSibling
    cursor.remove()
    cursor = next
  }
}

class TurnElement {
  readonly node = element('section', 'turn')
  private readonly heading = element('h3')
  private readonly error = element('p', 'error')
  private readonly plan = element('section', 'item execution-plan')
  private planEvents?: AbortController
  private renderPlan?: ReturnType<typeof executionPlan>
  private lastPlan?: TurnView['plan']
  private readonly content = element('div', 'turn-items')
  private readonly items = new Map<string, ItemElement>()
  private groups = new Map<string, OperationGroup>()
  private readonly loading = element('p', 'execution-metadata')
  private readonly retry = element('button')
  private readonly fork = element('button', 'fork-response')
  private forkItem?: string
  private metadata?: TurnMetadata
  private conflict = false
  private singleResponse = false
  private live?: InProgressMetadata | null

  constructor(
    onFork: (trigger: HTMLButtonElement, itemId: string) => void,
    onRetry: () => void,
    private readonly loadOutput: (id: string) => void,
    private readonly inspectFile?: (path: string, trigger: HTMLButtonElement) => void,
    private readonly files?: ConversationFiles,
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
    this.planEvents?.abort()
    for (const item of this.items.values()) item.dispose()
  }

  updateHeader(turn: TurnView) {
    this.node.dataset.status = turn.status
    setText(this.heading, statuses[turn.status])
    this.error.hidden = !turn.error && !turn.failed
    if (!this.error.hidden) {
      setText(this.error, turn.error ?? 'App Server reported an execution error.')
    }
    this.loading.hidden = turn.itemsRead !== 'loading' && turn.itemsRead !== 'queued' && turn.itemsRead !== 'error'
    setText(this.loading, turn.itemsRead === 'error' ? 'Could not load saved items.' : 'Loading saved items…')
    this.retry.hidden = turn.itemsRead !== 'error'
  }

  updatePlan(turn: TurnView) {
    if (turn.plan === this.lastPlan) return
    this.lastPlan = turn.plan
    this.plan.hidden = !turn.plan
    if (!turn.plan) return
    this.planEvents ??= new AbortController()
    this.renderPlan ??= executionPlan(this.plan, this.planEvents.signal)
    this.renderPlan(turn.plan)
  }

  updateItems(turn: TurnView, ids?: Iterable<string>) {
    let arrange = ids === undefined
    if (arrange) {
      for (const [id, view] of this.items) {
        if (turn.items.has(id)) continue
        view.dispose()
        this.items.delete(id)
      }
    }
    for (const id of ids ?? turn.items.keys()) {
      const item = turn.items.get(id)
      if (!item) continue
      let view = this.items.get(id)
      if (!view) {
        view = new ItemElement(this.inspectFile, this.loadOutput, this.files)
        this.items.set(id, view)
        arrange = true
      }
      const previousType = view.node.dataset.type
      const wasHidden = view.node.hidden
      view.update(item, this.metadata, this.conflict, this.singleResponse, this.live)
      arrange ||= previousType !== view.node.dataset.type || wasHidden !== view.node.hidden
    }
    if (arrange) this.arrangeItems(turn)
  }

  responseElement(itemId: string) {
    const node = this.items.get(itemId)?.node
    return node?.dataset.type === 'agentMessage' ? node : undefined
  }

  private arrangeItems(turn: TurnView) {
    const focused = document.activeElement
    const expanded = new Set([...this.groups.values()].filter(group => group.node.open))
    const next = new Map<string, OperationGroup>()
    const used = new Set<OperationGroup>()
    const nodes: HTMLElement[] = []
    let run: { id: string; node: HTMLElement; group?: OperationGroup }[] = []
    const flush = () => {
      if (run.length >= 2 && run.some(({ node }) => node.dataset.type !== 'reasoning')) {
        const group = run.find(entry => entry.group && !used.has(entry.group))?.group ?? new OperationGroup()
        // Keep expanded runs and visible individual details open when history changes a run.
        group.node.open = run.some(({ node, group }) => node.querySelector(':scope > .conversation-file:not([hidden])')
          || (group ? expanded.has(group) : node.querySelector(':scope > details[open]')))
        used.add(group)
        for (const { id } of run) next.set(id, group)
        group.update(run.map(entry => entry.node))
        nodes.push(group.node)
      } else {
        for (const { node } of run) nodes.push(node)
      }
      run = []
    }
    for (const [id, item] of turn.items) {
      const view = this.items.get(id)
      if (view?.node.hidden) continue
      if (!operationTypes.has(item.item?.type ?? item.stream ?? 'unknown')) {
        flush()
        if (view) nodes.push(view.node)
      } else if (view) {
        run.push({ id, node: view.node, group: this.groups.get(id) })
      }
    }
    flush()
    orderChildren(this.content, nodes)
    this.groups = next
    if (focused instanceof HTMLElement && document.activeElement !== focused && this.content.contains(focused)) {
      focused.focus({ preventScroll: true })
    }
  }

  update(turn: TurnView) {
    this.updateHeader(turn)
    this.updatePlan(turn)
    this.updateItems(turn)
  }

  updateMetadata(turn: TurnView, metadata: TurnMetadata | undefined, conflict: boolean, live?: InProgressMetadata | null) {
    this.metadata = metadata
    this.conflict = conflict
    this.live = live
    this.singleResponse = !!metadata?.singleResponse && !!turn.itemOrderConfirmed
      && [...turn.items.values()].filter(item => item.item?.type === 'agentMessage').length === 1
    for (const [id, view] of this.items) {
      const item = turn.items.get(id)
      if (item) view.updateMetadata(item, metadata, conflict, this.singleResponse, live)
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
    private readonly inProgressMetadata: (turnId: string) => InProgressMetadata | undefined,
    onVisible: (ids: string[]) => void,
    private readonly retryItems: (turnId: string) => void,
    private readonly loadOutput: (turnId: string, itemId: string) => void,
    private readonly files: ConversationFiles,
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
      const view = this.turns.get(turn.id)
      if (view) this.updateMetadata(view, turn)
    }
  }

  private updateMetadata(view: TurnElement, turn: TurnView) {
    const active = turn.status === 'inProgress' && !turn.failed
    const live = active ? this.inProgressMetadata(turn.id) ?? null : undefined
    const metadata = active ? undefined : this.snapshot?.turns.get(turn.id)
    view.updateMetadata(turn, metadata, !active && this.modelConflict(metadata?.ownerId, turn.id), live)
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

  history(conversation: Conversation | undefined, keepPosition = false, updateControls?: () => void) {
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
      this.updateMetadata(view, turn)
      if (view.node !== cursor) this.root.insertBefore(view.node, cursor)
      cursor = view.node.nextElementSibling
      view.updateFork(turn, this.forksAvailable)
    }
    updateControls?.()
    this.scroll.scrollTop = keepPosition
      ? previousTop + this.scroll.scrollHeight - previousHeight
      : this.scroll.scrollHeight
  }

  updateSavedItems(turn: TurnView, itemId?: string) {
    const { top, bottom } = this.scroll.getBoundingClientRect()
    const reading = this.root.querySelectorAll(
      '.markdown > *, .user-content > *, .operation-group > summary,'
      + ' .turn-items > article:not([data-type="agentMessage"], [data-type="userMessage"])',
    )
    const anchor = Array.from(reading).find(node => {
      if (node.closest('.operation-group:not([open]) > .turn-items')) return false
      const rect = node.getBoundingClientRect()
      return rect.bottom > top && rect.top < bottom && rect.height > 0
    })
    const offset = anchor?.getBoundingClientRect().top
    const view = this.turn(turn)
    if (itemId === undefined) {
      view.update(turn)
      this.updateMetadata(view, turn)
    } else view.updateItems(turn, [itemId])
    view.updateFork(turn, this.forksAvailable)
    if (anchor?.isConnected && offset !== undefined) {
      const collapsed = anchor.closest('.operation-group:not([open])')
      const visible = collapsed?.querySelector(':scope > summary') ?? anchor
      this.scroll.scrollTop += visible.getBoundingClientRect().top - offset
    }
  }

  update(turn: TurnView, itemId?: string, follow = true) {
    const stickToBottom = follow && this.nearBottom()
    const view = this.turn(turn)
    if (itemId === undefined) {
      view.update(turn)
      this.updateMetadata(view, turn)
    } else view.updateItems(turn, [itemId])
    view.updateFork(turn, this.forksAvailable)
    if (stickToBottom) this.scroll.scrollTop = this.scroll.scrollHeight
  }

  updatePlan(turn: TurnView, follow: boolean) {
    const stickToBottom = follow && this.nearBottom()
    this.turn(turn).updatePlan(turn)
    if (stickToBottom) this.scroll.scrollTop = this.scroll.scrollHeight
  }

  responseDom(turnId: string, itemId: string) {
    const node = this.turns.get(turnId)?.responseElement(itemId)
    const elementExists = !!node?.isConnected && this.root.contains(node)
    const bodyHasText = elementExists && !!node?.querySelector(':scope > .markdown')?.textContent?.trim()
    return { elementExists, bodyHasText }
  }

  stream(conversation: Conversation | undefined, items: Map<string, Set<string>>, follow: boolean) {
    const stickToBottom = follow && this.nearBottom()
    for (const [turnId, ids] of items) {
      const turn = conversation?.turns.get(turnId)
      if (!turn) continue
      const view = this.turn(turn)
      view.updateItems(turn, ids)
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
        () => this.retryItems(id), itemId => this.loadOutput(id, itemId), this.inspectFile, this.files)
      view.node.dataset.turnId = id
      view.updateHeader(turn)
      this.updateMetadata(view, turn)
      this.turns.set(turn.id, view)
      this.root.append(view.node)
      this.observer.observe(view.node)
    }
    return view
  }
}
