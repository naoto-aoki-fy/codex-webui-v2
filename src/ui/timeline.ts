import { citationResultItem, TurnCitations } from '../state/turn-citations.ts'
import type { Field, InProgressMetadata, Snapshot, TurnMetadata } from '../history/metadata.ts'
import type { Conversation, TurnView } from '../state/conversation.ts'
import { isTerminalTurn } from '../state/conversation.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import { decorativeIcon } from './elements.ts'
import { element, executionPlan, ItemElement } from './items.ts'
import { createMarkdownView, type MarkdownView } from './markdown.ts'
import { setText } from './text-block.ts'
import type { ConversationFiles } from './conversation-file.ts'
import { standby } from './standby.ts'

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

function fieldLabel(field?: Field) {
  switch (field?.status) {
    case 'recorded': return field.value
    case 'unspecified': return 'unspecified'
    case 'conflict': return 'conflicting evidence'
    default: return 'unavailable'
  }
}

function attributionField(label: string, icon: string, title: string) {
  const node = element('span', 'turn-attribution-field')
  const description = element('span', 'visually-hidden')
  description.textContent = label + ' '
  const value = element('span')
  const marker = decorativeIcon(icon)
  marker.title = title
  node.append(marker, description, value)
  return { node, value }
}

function sameField(first?: Field, second?: Field) {
  return (first?.status ?? 'unavailable') === (second?.status ?? 'unavailable')
    && (first?.status !== 'recorded' || (second?.status === 'recorded' && first.value === second.value))
}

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
  private readonly fork = element('button', 'icon-button')
  private readonly footer = element('footer', 'turn-footer')
  private readonly attribution = element('div', 'turn-attribution')
  private readonly model = attributionField('Turn model:', 'brain-ai', 'Model')
  private readonly effort = attributionField('Effort:', 'gauge', 'Effort')
  private readonly inherited = element('span')
  private readonly breakdown = element('details', 'response-attribution')
  private readonly responses = element('ol')
  private readonly modeNotice = element('p', 'turn-mode-notice')
  private readonly references = new TurnCitations()
  private terminal = false
  private metadata?: TurnMetadata

  constructor(
    onFork: (trigger: HTMLButtonElement) => void,
    onRetry: () => void,
    private readonly loadOutput: (id: string) => void,
    private readonly markdown: MarkdownView,
    private readonly inspectFile?: (path: string, trigger: HTMLButtonElement) => void,
    private readonly files?: ConversationFiles,
    private readonly agentName?: (id: string, path?: string) => string,
    private readonly restoredGroups?: Set<string>,
  ) {
    this.plan.hidden = true
    this.fork.hidden = this.attribution.hidden = this.breakdown.hidden = this.footer.hidden = true
    this.modeNotice.hidden = true
    this.inherited.textContent = 'Inherited'
    const summary = element('summary')
    summary.textContent = 'Model and effort by response'
    this.breakdown.append(summary, this.responses)
    this.attribution.append(this.model.node, this.effort.node, this.inherited)
    this.footer.append(this.fork, this.attribution, this.breakdown)
    this.loading.setAttribute('role', 'status')
    this.retry.type = 'button'
    this.retry.textContent = 'Retry saved items'
    this.retry.onclick = onRetry
    this.node.append(this.error, this.plan, this.content, this.loading, this.retry, this.footer, this.modeNotice, this.heading)
    this.fork.type = 'button'
    this.fork.title = 'Fork'
    this.fork.setAttribute('aria-label', 'Fork')
    const forkIcon = element('span', 'ui-icon icon-git-fork')
    forkIcon.setAttribute('aria-hidden', 'true')
    this.fork.append(forkIcon)
    this.fork.onclick = event => {
      if (event.detail <= 1) onFork(this.fork)
    }
  }

  dispose() {
    this.planEvents?.abort()
    for (const item of this.items.values()) item.dispose()
  }

  updateHeader(turn: TurnView) {
    this.node.dataset.status = turn.status
    this.terminal = isTerminalTurn(turn.status)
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
    if (!turn.plan) {
      this.planEvents?.abort()
      this.planEvents = this.renderPlan = undefined
      this.plan.replaceChildren()
      return
    }
    this.planEvents ??= new AbortController()
    this.renderPlan ??= executionPlan(this.plan, this.planEvents.signal, this.markdown, turn.id, this.files)
    this.renderPlan(turn.plan)
  }

  updateItems(turn: TurnView, ids?: Iterable<string>, reconcile = false) {
    this.references.update(turn.items, ids, reconcile)
    let arrange = reconcile || ids === undefined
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
        view = new ItemElement(this.markdown, this.inspectFile, this.loadOutput, this.files, this.agentName, this.references)
        this.items.set(id, view)
        arrange = true
      }
      const previousType = view.node.dataset.type
      const wasHidden = view.node.hidden
      view.update(item, this.metadata, turn.id)
      arrange ||= previousType !== view.node.dataset.type || wasHidden !== view.node.hidden
    }
    if (arrange) {
      this.arrangeItems(turn)
      this.updatePostModes(turn)
    }
  }

  private updatePostModes(turn: TurnView) {
    const mode = turn.rolloutMode
    const plan = mode ? mode.status === 'recorded' && mode.value === 'plan'
      : turn.submittedMode === 'plan' && !turn.provisionalPlanRejected
    let hasPost = false
    for (const [id, item] of turn.items) {
      if (item.item?.type !== 'userMessage') continue
      this.items.get(id)?.updatePlanMode(plan)
      hasPost = true
    }
    const notice = !hasPost || plan || mode?.status === 'recorded' ? ''
      : mode?.status === 'conflict' ? 'Default / Plan: Record inconsistency' : 'Default / Plan: No Record'
    setText(this.modeNotice, notice)
    this.modeNotice.hidden = !notice
  }

  responseElement(itemId: string) {
    const node = this.items.get(itemId)?.node
    return node?.dataset.type === 'agentMessage' ? node : undefined
  }

  refreshAgentLinks() {
    for (const item of this.items.values()) item.refreshAgentLinks()
  }

  openOperations() {
    return new Set([...this.groups].filter(([, group]) => group.node.open).map(([id]) => id))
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
        let restored = false
        for (const { id } of run) restored = this.restoredGroups?.delete(id) || restored
        group.node.open = restored || run.some(({ node, group }) => node.querySelector(':scope > .conversation-file:not([hidden])')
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

  update(turn: TurnView, changedItems?: readonly string[]) {
    this.updateHeader(turn)
    this.updatePlan(turn)
    this.updateItems(turn, changedItems, true)
  }

  updateMetadata(turn: TurnView, metadata: TurnMetadata | undefined, conflict: boolean, live?: InProgressMetadata) {
    this.metadata = metadata
    for (const [id, view] of this.items) {
      const item = turn.items.get(id)
      if (item) view.updateMetadata(item, metadata)
    }
    const attribution = live ?? metadata?.attribution
    const replies = this.terminal ? [...turn.items.values()].filter(item =>
      (item.item?.type ?? item.stream) === 'agentMessage') : []
    this.attribution.hidden = !attribution && !replies.length
    this.inherited.hidden = !metadata?.inherited
    const legacy = turn.itemOrderConfirmed && replies.length === 1 ? metadata?.singleResponse : undefined
    const records = replies.map(({ id }) => {
      const record = metadata?.items.get(id) ?? legacy
      return conflict && record?.model ? { ...record, model: { status: 'conflict' as const } } : record
    })
    const models = new Set(records.flatMap(record => record?.model?.status === 'recorded' ? [record.model.value] : []))
    const model = conflict || models.size > 1 ? { status: 'conflict' as const } : attribution?.model
    setText(this.model.value, fieldLabel(model))
    setText(this.effort.value, fieldLabel(attribution?.effort))
    this.breakdown.hidden = !records.some(record =>
      !sameField(record?.model, model) || !sameField(record?.effort, attribution?.effort))
    if (this.breakdown.hidden) {
      this.breakdown.open = false
      this.responses.replaceChildren()
    } else {
      this.responses.replaceChildren(...records.map(record => {
        const row = element('li')
        row.textContent = `Model: ${fieldLabel(record?.model)} · Effort: ${fieldLabel(record?.effort)}`
        return row
      }))
    }
    this.updatePostModes(turn)
    this.updateFooterVisibility()
  }

  updateFork(available: boolean) {
    this.fork.hidden = !this.terminal || !available
    this.updateFooterVisibility()
  }

  private updateFooterVisibility() {
    this.footer.hidden = this.fork.hidden && this.attribution.hidden
  }
}

export type ReadingPosition = {
  top: number
  follow: boolean
  anchor?: { node: Element; offset: number }
}

export class Timeline {
  private readonly turns = new Map<string, TurnElement>()

  private readonly visible = new Set<Element>()
  private readonly observer: IntersectionObserver
  readonly markdown: MarkdownView

  private forksAvailable = false
  private snapshot?: Snapshot
  private restoredOperations?: ReadonlyMap<string, ReadonlySet<string>>

  constructor(
    private readonly root: HTMLElement,
    private readonly scroll: HTMLElement,
    private readonly onFork: (trigger: HTMLButtonElement, turnId: string) => void,
    private readonly inspectFile: (path: string, trigger: HTMLButtonElement) => void,
    private readonly modelConflict: (ownerId: string | undefined, turnId: string) => boolean,
    private readonly inProgressMetadata: (turnId: string) => InProgressMetadata | undefined,
    onVisible: (ids: string[]) => void,
    private readonly retryItems: (turnId: string) => void,
    private readonly loadOutput: (turnId: string, itemId: string) => void,
    private readonly files: ConversationFiles,
    private readonly agentName: (id: string, path?: string) => string,
  ) {
    this.markdown = createMarkdownView(root, scroll, render => {
      standby.render(() => this.preserveReadingPosition(render, true, '.markdown'))
    }, render => this.preserveReadingPosition(render, true))
    this.observer = new IntersectionObserver(entries => {
      if (standby.active) return
      for (const entry of entries) {
        if (!this.root.contains(entry.target)) continue
        if (entry.isIntersecting && entry.intersectionRect.height > 0) this.visible.add(entry.target)
        else this.visible.delete(entry.target)
      }
      onVisible([...this.root.children].reverse()
        .filter(node => this.visible.has(node)).map(node => (node as HTMLElement).dataset.turnId!))
    }, { root: scroll, threshold: [0, 0.00001] })
  }

  setRenderersActive(active: boolean) {
    this.markdown.setActive(active)
  }

  setMathEnabled(enabled: boolean) { this.markdown.formulas.setEnabled(enabled) }

  setMermaidEnabled(enabled: boolean) { this.markdown.diagrams.setMermaidEnabled(enabled) }

  metadata(conversation: Conversation | undefined, snapshot?: Snapshot, modeTurns?: ReadonlySet<string>) {
    const previous = this.snapshot
    this.snapshot = snapshot
    for (const turn of conversation?.turns.values() ?? []) {
      const view = this.turns.get(turn.id)
      if (view && (turn.status === 'inProgress'
        || modeTurns?.has(turn.id)
        || previous?.turns.get(turn.id) !== snapshot?.turns.get(turn.id))) this.updateMetadata(view, turn)
    }
  }

  private updateMetadata(view: TurnElement, turn: TurnView) {
    const active = turn.status === 'inProgress' && !turn.failed
    const live = active ? this.inProgressMetadata(turn.id) : undefined
    const metadata = active ? undefined : this.snapshot?.turns.get(turn.id)
    view.updateMetadata(turn, metadata, !active && this.modelConflict(metadata?.ownerId, turn.id), live)
  }

  setForkAvailable(available: boolean) {
    if (this.forksAvailable === available) return
    this.forksAvailable = available
    for (const view of this.turns.values()) view.updateFork(available)
  }

  openOperations() {
    const result = new Map<string, ReadonlySet<string>>()
    for (const [id, turn] of this.turns) {
      const open = turn.openOperations()
      if (open.size) result.set(id, open)
    }
    return result
  }

  reset(openOperations?: ReadonlyMap<string, ReadonlySet<string>>, diagramScope?: string) {
    for (const turn of this.turns.values()) turn.dispose()
    this.markdown.diagrams.reset(diagramScope)
    this.markdown.previews.selections.scope = diagramScope
    this.observer.disconnect()
    this.visible.clear()
    this.root.replaceChildren()
    this.turns.clear()
    this.snapshot = undefined
    this.restoredOperations = openOperations
  }

  history(conversation: Conversation | undefined, keepPosition = false, updateControls?: () => void) {
    const previousHeight = this.scroll.scrollHeight
    const previousTop = this.scroll.scrollTop
    this.renderHistory(conversation)
    updateControls?.()
    this.scroll.scrollTop = keepPosition
      ? previousTop + this.scroll.scrollHeight - previousHeight
      : this.scroll.scrollHeight
  }

  readingPosition(follow: boolean): ReadingPosition {
    const position: ReadingPosition = { top: this.scroll.scrollTop, follow: follow && this.nearBottom() }
    const node = position.follow ? undefined : this.readingAnchor()
    if (node) position.anchor = { node, offset: node.getBoundingClientRect().top - this.scroll.getBoundingClientRect().top }
    return position
  }

  refresh(conversation: Conversation | undefined, snapshot: Snapshot | undefined,
    position: ReadingPosition | undefined, updateControls: () => void,
  ) {
    this.snapshot = snapshot
    if (!position || position.follow) {
      this.history(conversation, false, updateControls)
      return
    }
    this.renderHistory(conversation)
    updateControls()
    this.scroll.scrollTop = position.top
    if (position.anchor && this.root.contains(position.anchor.node)) {
      const { node, offset } = position.anchor
      const visible = node.closest('.operation-group:not([open])')?.querySelector(':scope > summary') ?? node
      this.scroll.scrollTop += visible.getBoundingClientRect().top - this.scroll.getBoundingClientRect().top - offset
    }
  }

  reconcileHistory(conversation: Conversation | undefined, changed: ReadonlyMap<string, readonly string[]>, follow: boolean) {
    this.preserveReadingPosition(() => this.renderHistory(conversation, changed), follow)
  }

  private renderHistory(conversation: Conversation | undefined, changed?: ReadonlyMap<string, readonly string[]>) {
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
      const existed = this.turns.has(turn.id)
      const view = this.turn(turn)
      if (!changed || changed.has(turn.id) || !existed) {
        view.update(turn, existed ? changed?.get(turn.id) : undefined)
        this.updateMetadata(view, turn)
        view.updateFork(this.forksAvailable)
      }
      if (view.node !== cursor) this.root.insertBefore(view.node, cursor)
      cursor = view.node.nextElementSibling
    }
  }

  updateSavedItems(turn: TurnView, itemId?: string, follow = false) {
    this.preserveReadingPosition(() => {
      const view = this.turn(turn)
      if (itemId === undefined) {
        view.update(turn)
        this.updateMetadata(view, turn)
      } else view.updateItems(turn, [itemId])
      view.updateFork(this.forksAvailable)
    }, follow)
  }

  private readingAnchor(markdownAnchors = '.markdown-plain, .markdown > *') {
    const { top, bottom } = this.scroll.getBoundingClientRect()
    const reading = this.root.querySelectorAll(
      markdownAnchors + ', .user-content > *, .operation-group > summary,'
      + ' .turn-items > article:not([data-type="agentMessage"], [data-type="userMessage"])',
    )
    return Array.from(reading).find(node => {
      if (node.closest('.operation-group:not([open]) > .turn-items')) return false
      const rect = node.getBoundingClientRect()
      return rect.bottom > top && rect.top < bottom && rect.height > 0
    })
  }

  private preserveReadingPosition(update: () => void, follow = false, markdownAnchors?: string) {
    if (follow && this.nearBottom()) {
      update()
      this.scroll.scrollTop = this.scroll.scrollHeight
      return
    }
    const anchor = this.readingAnchor(markdownAnchors)
    const offset = anchor?.getBoundingClientRect().top
    update()
    if (anchor?.isConnected && offset !== undefined) {
      const collapsed = anchor.closest('.operation-group:not([open])')
      const visible = collapsed?.querySelector(':scope > summary') ?? anchor
      this.scroll.scrollTop += visible.getBoundingClientRect().top - offset
    }
  }

  update(turn: TurnView, itemId?: string, follow = true) {
    if (itemId !== undefined && citationResultItem(turn.items.get(itemId)?.item)) {
      this.updateSavedItems(turn, itemId, follow)
      return
    }
    const stickToBottom = follow && this.nearBottom()
    const view = this.turn(turn)
    if (itemId === undefined) {
      view.update(turn)
      this.updateMetadata(view, turn)
    } else {
      view.updateItems(turn, [itemId])
      if (isTerminalTurn(turn.status)) this.updateMetadata(view, turn)
    }
    view.updateFork(this.forksAvailable)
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

  nearBottom() {
    return this.scroll.scrollHeight - this.scroll.scrollTop - this.scroll.clientHeight < 80
  }

  refreshAgentLinks() {
    for (const turn of this.turns.values()) turn.refreshAgentLinks()
  }

  private turn(turn: TurnView) {
    let view = this.turns.get(turn.id)
    if (!view) {
      const id = turn.id
      view = new TurnElement(trigger => this.onFork(trigger, id),
        () => this.retryItems(id), itemId => this.loadOutput(id, itemId), this.markdown, this.inspectFile, this.files, this.agentName,
        new Set(this.restoredOperations?.get(id)))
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
