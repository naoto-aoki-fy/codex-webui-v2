import { TurnCitations } from '../state/turn-citations.ts'
import { standby } from './standby.ts'
import { ItemTimestamp } from './item-timestamp.ts'
import type { TurnMetadata } from '../history/metadata.ts'
import { uploadedPaths } from '../codex/workspace-path.ts'
import type { UserInput } from '../protocol/generated/v2/UserInput.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import type { TurnPlanUpdatedNotification } from '../protocol/generated/v2/TurnPlanUpdatedNotification.ts'
import type { FileUpdateChange } from '../protocol/generated/v2/FileUpdateChange.ts'
import { commandOutputLimit, type ItemView } from '../state/conversation.ts'
import { subagentTargets } from '../state/subagents.ts'
import { threadHash } from '../state/thread-route.ts'
import { diffText } from './diff.ts'
import { historicalImageUrl } from '../codex/image-input.ts'
import { parseMarkdown, type MarkdownView } from './markdown.ts'
import type { MarkdownLexer } from './markdown-loader.ts'
import { copyAction, copyableBlock, element, scrollableText, setText } from './text-block.ts'
import { conversationFile, skillTextReader, type ConversationFiles } from './conversation-file.ts'
import { decorativeIcon } from './elements.ts'
import type { PreviewOwner } from './preview-controls.ts'

export { element }

type Renderer = (view: ItemView) => void

const executionStatuses: Record<string, string> = {
  inProgress: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  declined: 'Declined',
}

export function executionStatus(status?: string | null) {
  if (!status) return ''
  return Object.hasOwn(executionStatuses, status) ? executionStatuses[status] : status
}

function titled(node: HTMLElement, title: string) {
  const heading = element('h4')
  heading.textContent = title
  node.append(heading)
}

function disclosure(node: HTMLElement, title: string) {
  const details = element('details', 'item-details')
  const summary = element('summary')
  summary.textContent = title
  details.append(summary)
  node.append(details)
  return { details, summary }
}

function sameUserInput(before: UserInput, after: UserInput) {
  if (before === after) return true
  const fields = ['type', 'text', 'url', 'fileId', 'name', 'path'] as const
  const old = before as Partial<Record<(typeof fields)[number], unknown>>
  const next = after as typeof old
  return fields.every(field => old[field] === next[field])
}

function renderUserSkills(node: HTMLElement, skills: Extract<UserInput, { type: 'skill' }>[],
  signal: AbortSignal, files?: ConversationFiles,
) {
  node.hidden = !skills.length
  if (!skills.length) {
    node.replaceChildren()
    return
  }
  const single = skills.length === 1
  const pathsByLabel = new Map<string, string>()
  const ambiguousLabels = new Set<string>()
  const entries = skills.map(skill => {
    const name = typeof skill.name === 'string' && skill.name ? skill.name : 'Unnamed skill'
    const path = typeof skill.path === 'string' ? skill.path : ''
    // Make otherwise indistinguishable characters visible without confusing literal percent escapes.
    const displayPath = path.replace(/%|^ +| +$| {2,}|[^\S ]|[\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, encodeURIComponent)
    const key = JSON.stringify([name.normalize('NFC'), displayPath.normalize('NFC')])
    const existingPath = pathsByLabel.get(key)
    if (existingPath === undefined) pathsByLabel.set(key, path)
    else if (existingPath !== path) ambiguousLabels.add(key)
    return { name, path, displayPath, key }
  })
  function skillAction({ name, path, displayPath, key }: (typeof entries)[number]) {
    // Encode non-ASCII scalar values and leave existing escapes and lone surrogates alone.
    if (ambiguousLabels.has(key)) displayPath = displayPath.replace(/[\u0080-\uD7FF\uE000-\u{10FFFF}]/gu, encodeURIComponent)

    const label = element('code')
    label.textContent = name
    const status = element('p', 'user-skill-status')
    status.setAttribute('role', 'status')
    const read = skillTextReader(files, signal, status)
    const button = element('button', single ? 'user-skill-badge' : 'user-skill-name')
    button.type = 'button'
    button.setAttribute('aria-label', single ? `Skill ${name}, open complete text in a new tab`
      : `Open complete text for ${name}${displayPath ? ` at ${displayPath}` : ''} in a new tab`)
    if (single) button.append('Skill ')
    button.append(label)
    button.onclick = () => read(path)
    return { button, displayPath, status }
  }
  if (single) {
    const { button, status } = skillAction(entries[0])
    node.replaceChildren(button, status)
    return
  }
  const details = element('details')
  const summary = element('summary', 'user-skill-badge')
  summary.textContent = `Skills (${skills.length})`
  const list = element('ul')
  list.append(...entries.map(skill => {
    const { button, displayPath, status } = skillAction(skill)
    const row = element('li')
    const pathText = element('code', 'user-skill-path')
    pathText.textContent = displayPath || 'Path unavailable'
    row.append(button, pathText, status)
    return row
  }))
  details.append(summary, list)
  node.replaceChildren(details)
}

function userMessage(node: HTMLElement, footer: HTMLElement, signal: AbortSignal, markdown: MarkdownView,
  owner: PreviewOwner, inspectFile?: (path: string, trigger: HTMLButtonElement) => void, files?: ConversationFiles): Renderer {
  titled(node, 'You')
  const skills = element('div', 'user-skills')
  skills.hidden = true
  const content = element('div', 'user-content')
  const copies = element('div', 'message-copy-actions')
  copies.hidden = true
  footer.append(copies)
  node.append(skills, content, footer)
  let previous: ItemView['item']
  let inputs: AbortController | undefined
  return ({ item }) => {
    if (item?.type !== 'userMessage' || item === previous) return
    const old = previous?.type === 'userMessage' ? previous.content : []
    previous = item
    if (old.length === item.content.length && old.every((input, index) => sameUserInput(input, item.content[index]))) return
    inputs?.abort()
    inputs = new AbortController()
    const inputLifetime = AbortSignal.any([signal, inputs.signal])
    const textInputs = item.content.filter(input => input.type === 'text')
    renderUserSkills(skills, item.content.filter(input => input.type === 'skill'), inputLifetime, files)
    copies.replaceChildren(...textInputs.map((input, index) => {
      const number = textInputs.length > 1 ? ` ${index + 1}` : ''
      return copyAction(`Copy message text${number}`, () => input.text, inputLifetime)
    }))
    copies.hidden = !textInputs.length
    const body = Array.from(item.content.entries()).filter(([, input]) => input.type !== 'skill')
    content.hidden = !body.length && !skills.hidden
    content.replaceChildren(...body.map(([index, input]) => {
      if (input.type === 'text') {
        const text = element('div', 'markdown user-text')
        markdown.renderBody(text, inputLifetime, files, [...owner, index])(input.text)
        const paths = inspectFile ? uploadedPaths(input.text) : []
        const group = element('div')
        group.append(text)
        for (const path of paths) {
          const inspect = element('button')
          inspect.type = 'button'
          inspect.textContent = `Inspect uploaded file · ${path.split('/').at(-1)}`
          inspect.setAttribute('aria-haspopup', 'dialog')
          inspect.onclick = () => inspectFile?.(path, inspect)
          group.append(inspect)
        }
        return group
      }
      if (input.type === 'image' && 'url' in input && typeof input.url === 'string' && input.url.startsWith('data:')) {
        const details = element('details', 'item-details')
        const summary = element('summary')
        summary.textContent = 'Inline image'
        details.append(summary)
        let loaded = false
        details.ontoggle = () => standby.render(() => {
          if (!details.open || loaded) return
          loaded = true
          const url = historicalImageUrl(input.url)
          const unavailable = element('p')
          unavailable.textContent = 'Image content is unavailable.'
          if (!url) {
            details.append(unavailable)
            return
          }
          const image = element('img', 'historical-image')
          image.alt = 'Historical image attachment'
          image.onerror = () => standby.render(() => image.replaceWith(unavailable))
          image.src = url
          details.append(image)
        })
        return details
      }
      const reference = element('p', 'historical-reference')
      switch (input.type) {
        case 'image':
          reference.textContent = 'fileId' in input && typeof input.fileId === 'string'
            ? `Image file ID: ${input.fileId} · Content unavailable` : 'Image attachment · Content unavailable'
          break
        case 'localImage':
        case 'localAudio':
          reference.textContent = `${input.type === 'localImage' ? 'Server image' : 'Server audio'}: ${typeof input.path === 'string'
            ? input.path : 'Path unavailable'} · Content unavailable`
          break
        case 'mention':
          reference.textContent = ['Native mention',
            typeof input.name === 'string' ? input.name : '', typeof input.path === 'string' ? input.path : ''].filter(Boolean).join(' · ')
          break
        case 'audio':
          reference.textContent = 'fileId' in input && typeof input.fileId === 'string'
            ? `Audio file ID: ${input.fileId} · Content unavailable` : 'Audio attachment · Content unavailable'
          break
        default:
          reference.textContent = 'Unsupported native input'
      }
      return reference
    }))
  }
}

function agentMessage(node: HTMLElement, footer: HTMLElement, signal: AbortSignal, markdown: MarkdownView,
  owner: PreviewOwner, references: TurnCitations, files?: ConversationFiles): Renderer {
  titled(node, 'Codex')
  const body = element('div', 'markdown')
  let source = ''
  footer.append(copyAction('Copy response', () => source, signal))
  node.append(body, footer)
  const render = markdown.renderBody(body, signal, files, owner, references)
  return ({ item, delta }) => {
    source = (item?.type === 'agentMessage' ? item.text : '') + delta
    render(source)
  }
}

function proposedPlan(node: HTMLElement, footer: HTMLElement, signal: AbortSignal, markdown: MarkdownView,
  owner: PreviewOwner, files?: ConversationFiles): Renderer {
  titled(node, 'Proposed plan')
  const body = element('div', 'markdown')
  let current: ItemView
  const source = ({ item, delta }: ItemView) => (item?.type === 'plan' ? item.text : '') + delta
  footer.append(copyAction('Copy proposed plan', () => source(current), signal))
  node.append(body, footer)
  const render = markdown.renderBody(body, signal, files, owner)
  return view => {
    current = view
    render(source(view))
  }
}

export function reasoningParts({ item, summaryDeltas }: ItemView) {
  const parts = new Map((item?.type === 'reasoning' ? item.summary : []).map((text, index) => [index, text]))
  for (const [index, delta] of summaryDeltas ?? []) parts.set(index, (parts.get(index) ?? '') + delta)
  return Array.from(parts).sort(([a], [b]) => a - b).map(([, text]) => text).filter(Boolean)
}

function reasoning(node: HTMLElement, signal: AbortSignal, markdown: MarkdownView): Renderer {
  const { details } = disclosure(node, 'Reasoning summary')
  const body = element('div', 'markdown')
  const render = markdown.renderBody(body, signal)
  details.append(body)
  const unavailable = element('p', 'execution-metadata')
  unavailable.textContent = 'Reasoning summary unavailable.'
  node.append(unavailable)
  return view => {
    const parts = reasoningParts(view)
    render(parts.join('\n\n'))
    node.hidden = !parts.length && !view.completed
    details.hidden = !parts.length
    unavailable.hidden = !!parts.length
  }
}

const planStatuses = { pending: 'Pending', inProgress: 'In progress', completed: 'Completed' }

export function executionPlanMarkdown({ explanation, plan }: TurnPlanUpdatedNotification, lexer?: MarkdownLexer) {
  const steps = plan.map(({ step, status }, index) => {
    const marker = `${index + 1}. `
    const indent = ' '.repeat(marker.length)
    const body = step.replace(/(\r\n|[\r\n])(?=[^\r\n])/g, `$1${indent}`)
    const label = `${marker}[${planStatuses[status]}]`
    let firstType
    try {
      if (lexer) firstType = parseMarkdown(step, lexer)[0]?.type
    } catch {
      // Preserve the source even when the lexer cannot parse deeply nested content.
    }
    return firstType === 'paragraph' || !step ? `${label} ${body}` : `${label}\n\n${indent}${body}`
  })
  return [explanation, steps.join('\n')].filter(Boolean).join('\n\n')
}

function groupedOperationDetails({ item }: ItemView) {
  if (!item) return ''
  const fields: unknown[] = []
  switch (item.type) {
    case 'webSearch': fields.push(item.query, item.action?.type); break
    case 'dynamicToolCall':
      fields.push(item.namespace, item.tool, item.status)
      if (Array.isArray(item.contentItems)) {
        for (const output of item.contentItems) if (output?.type === 'inputText') fields.push(output.text)
      }
      break
    case 'collabAgentToolCall': fields.push(item.tool, item.status, item.model); break
    case 'functionCallOutput':
      fields.push(item.namespace, item.name)
      if (typeof item.output === 'string') fields.push(item.output)
      else if (Array.isArray(item.output)) {
        for (const output of item.output) if (output?.type === 'input_text') fields.push(output.text)
      }
      break
    case 'subAgentActivity': fields.push(item.kind, item.agentPath, item.model); break
    case 'imageGeneration':
      fields.push(item.status, item.revisedPrompt, item.savedPath)
      if ('fileId' in item) fields.push(item.fileId)
      break
    case 'sleep':
      if (Number.isFinite(item.durationMs)) fields.push(`Duration ${item.durationMs} ms`)
      break
  }
  return fields.filter(field => typeof field === 'string' && field).join('\n')
}

function imageView(node: HTMLElement, signal: AbortSignal, files?: ConversationFiles): Renderer {
  titled(node, 'imageView')
  const details = element('p', 'execution-metadata operation-metadata')
  let path: string | undefined
  node.append(details)
  const preview = files && conversationFile('Show current image', () => path ? { path } : undefined, files, signal)
  if (preview) node.append(preview.trigger, preview.panel)
  return ({ item }) => {
    path = item?.type === 'imageView' && typeof item.path === 'string' ? item.path : undefined
    setText(details, path ?? '')
    details.hidden = !path
    if (preview) preview.trigger.hidden = !path
  }
}

export function executionPlan(node: HTMLElement, signal: AbortSignal, markdown: MarkdownView, turnId: string, files?: ConversationFiles) {
  titled(node, 'Execution plan')
  const description = element('div', 'markdown')
  const owner = (position: number | 'description'): PreviewOwner => [turnId, 'execution-plan', position]
  const renderDescription = markdown.renderBody(description, signal, files, owner('description'))
  const steps = element('ol', 'plan-steps')
  const rows: ReturnType<typeof planRow>[] = []
  let current: TurnPlanUpdatedNotification
  node.append(description, steps, copyAction('Copy execution plan', () => executionPlanMarkdown(current, markdown.lexer()), signal))

  function planRow(index: number) {
    const row = element('li')
    const body = element('div', 'markdown')
    const status = element('span', 'plan-status')
    const lifetime = new AbortController()
    row.append(body, ' ', status)
    steps.append(row)
    return { row, render: markdown.renderBody(body, AbortSignal.any([signal, lifetime.signal]), files, owner(index)), status, lifetime }
  }

  return (update: TurnPlanUpdatedNotification) => {
    current = update
    const { explanation, plan } = update
    renderDescription(explanation ?? '')
    description.hidden = !explanation
    steps.hidden = !plan.length
    for (const [index, { step, status }] of plan.entries()) {
      const view = rows[index] ??= planRow(index)
      view.render(step)
      view.status.dataset.status = status
      setText(view.status, planStatuses[status])
    }
    for (const { row, lifetime } of rows.splice(plan.length)) {
      lifetime.abort()
      row.remove()
    }
  }
}

function savedOutput(details: HTMLDetailsElement, load?: (id: string) => void) {
  const status = element('p', 'execution-metadata')
  status.setAttribute('role', 'status')
  const retry = element('button')
  retry.type = 'button'
  retry.textContent = 'Retry details'
  details.append(status, retry)
  let current: ItemView | undefined
  retry.onclick = () => { if (current) load?.(current.id) }
  details.ontoggle = () => {
    if (details.open && current?.outputDeferred && !current.outputRead) load?.(current.id)
  }
  return (view: ItemView) => {
    current = view
    status.hidden = !view.outputDeferred || view.outputRead === undefined
    setText(status, view.outputRead === 'error' ? 'Could not load saved details.' : 'Loading saved details…')
    retry.hidden = !view.outputDeferred || view.outputRead !== 'error'
  }
}

function commandExecution(node: HTMLElement, signal: AbortSignal, load?: (id: string) => void): Renderer {
  const { details, summary } = disclosure(node, '')
  const label = element('span', 'command-label')
  label.textContent = 'Command'
  const preview = element('code', 'command-preview')
  const status = element('span', 'execution-status')
  const statusText = document.createTextNode('')
  status.append(decorativeIcon('execution-status'), statusText)
  summary.append(decorativeIcon('disclosure'), label, preview, status)
  const command = scrollableText('Command')
  const metadata = element('p', 'execution-metadata')
  const output = scrollableText('Command output')
  const omission = element('p', 'execution-metadata')
  omission.textContent = 'Earlier command output omitted'
  const rendered = document.createTextNode('')
  output.append(rendered)
  let fullOutput = ''
  const block = copyableBlock('command output', output, () => fullOutput, signal)
  details.append(command, metadata, omission, block)
  const updateOutput = savedOutput(details, load)

  return view => {
    const { item, delta, outputOmitted } = view
    if (view.outputDeferred) setText(label, 'Show details')
    updateOutput(view)
    const execution = item?.type === 'commandExecution' ? item : undefined
    setText(preview, execution?.command ?? '')
    const statusLabel = executionStatus(execution?.status)
    if (statusText.data !== statusLabel) statusText.data = statusLabel
    status.hidden = !statusLabel
    status.dataset.status = execution?.status ?? ''
    setText(command, execution?.command ?? '')
    command.hidden = !execution?.command
    const info = [
      execution?.cwd && `Working directory ${execution.cwd}`,
      execution?.exitCode != null && `Exit code ${execution.exitCode}`,
      execution?.durationMs != null && `Duration ${execution.durationMs} ms`,
    ].filter(Boolean).join('\n')
    setText(metadata, info)
    metadata.hidden = !info
    fullOutput = outputOmitted ? delta : (execution?.aggregatedOutput ?? '') + delta
    const tail = fullOutput.slice(-commandOutputLimit)
    omission.hidden = !outputOmitted && fullOutput.length <= commandOutputLimit
    block.hidden = !tail
    if (tail === rendered.data) return
    if (tail.startsWith(rendered.data)) rendered.appendData(tail.slice(rendered.length))
    else rendered.data = tail
  }
}

function mcpToolCall(node: HTMLElement, signal: AbortSignal, load?: (id: string) => void): Renderer {
  titled(node, 'MCP tool')
  const metadata = element('p', 'execution-metadata')
  node.append(metadata)
  const { details } = disclosure(node, 'Show details')
  const updateOutput = savedOutput(details, load)
  const output = scrollableText('MCP result')
  let text = ''
  const block = copyableBlock('MCP result', output, () => text, signal)
  details.append(block)
  let previous: ItemView['item']
  return view => {
    const { item } = view
    if (item?.type !== 'mcpToolCall') return
    updateOutput(view)
    details.hidden = !view.outputDeferred && !item.result && !item.error
    if (item === previous) return
    previous = item
    setText(metadata, [item.server, item.tool, executionStatus(item.status)].filter(Boolean).join(' · '))
    const result = item.result
    const content = result?.content.map(part => {
      if (part && typeof part === 'object' && !Array.isArray(part)
        && part.type === 'text' && typeof part.text === 'string') return part.text
      return JSON.stringify(part, null, 2)
    }) ?? []
    if (result?.structuredContent != null) content.push(JSON.stringify(result.structuredContent, null, 2))
    if (result?._meta != null) content.push(JSON.stringify(result._meta, null, 2))
    if (item.error) content.unshift(item.error.message)
    text = content.join('\n\n')
    setText(output, text)
    block.hidden = !text
  }
}

function fileChanges(node: HTMLElement, signal: AbortSignal): Renderer {
  const { details, summary } = disclosure(node, 'Files')
  const list = element('ul', 'changed-files')
  const empty = element('p', 'execution-metadata')
  empty.textContent = 'File change details unavailable.'
  details.append(list, empty)
  let previous: ItemView['changes']
  type FileRow = { change: FileUpdateChange; row: HTMLLIElement }
  let fileViews = new Map<string, FileRow>()
  return ({ item, changes }) => {
    const file = item?.type === 'fileChange' ? item : undefined
    const entries = changes ?? file?.changes
    const status = executionStatus(file?.status)
    setText(summary, [entries?.length ? `${entries.length} ${entries.length === 1 ? 'file' : 'files'}` : 'Files', status]
      .filter(Boolean).join(' · '))
    empty.hidden = !!entries?.length
    list.hidden = !entries?.length
    if (entries === previous) return
    previous = entries
    const next = new Map<string, FileRow>()
    const occurrences = new Map<string, number>()
    for (const change of entries ?? []) {
      const { path, kind, diff } = change
      const move = kind.type === 'update' ? kind.move_path : undefined
      const occurrence = occurrences.get(path) ?? 0
      occurrences.set(path, occurrence + 1)
      const key = JSON.stringify([path, occurrence])
      const old = fileViews.get(key)
      const row = old?.row ?? element('li')
      const oldKind = old?.change.kind
      if (old?.change.diff !== diff || oldKind?.type !== kind.type
        || (oldKind?.type === 'update' && oldKind.move_path !== move)) {
        const label = element('p', 'file-path')
        label.textContent = `${kind.type} ${path}${move ? ` → ${move}` : ''}`
        row.replaceChildren(label)
        if (diff) row.append(copyableBlock('diff', diffText(diff), () => diff, signal))
        else {
          const unavailable = element('p', 'execution-metadata')
          unavailable.textContent = 'Detailed diff unavailable.'
          row.append(unavailable)
        }
      }
      next.set(key, { change, row })
    }
    for (const [key, { row }] of fileViews) if (!next.has(key)) row.remove()
    let cursor = list.firstElementChild
    for (const { row } of next.values()) {
      if (row !== cursor) list.insertBefore(row, cursor)
      cursor = row.nextElementSibling
    }
    fileViews = next
  }
}

export class ItemElement {
  readonly node = element('article', 'item')
  private groupDetails?: HTMLElement
  private agentLinks?: {
    list: HTMLUListElement
    links: Map<string, HTMLAnchorElement>
    path?: string
  }
  private renderer?: Renderer
  private events?: AbortController
  private timestamp?: ItemTimestamp
  private planMode?: HTMLElement

  constructor(
    private readonly markdown: MarkdownView,
    private readonly inspectFile?: (path: string, trigger: HTMLButtonElement) => void,
    private readonly loadOutput?: (id: string) => void,
    private readonly files?: ConversationFiles,
    private readonly agentName?: (id: string, path?: string) => string,
    private readonly references = new TurnCitations(),
  ) {}

  dispose() { this.events?.abort() }

  updateMetadata(view: ItemView, turn?: TurnMetadata) {
    this.timestamp?.update(view, turn?.items.get(view.id))
  }

  updatePlanMode(visible: boolean) {
    if (this.planMode) this.planMode.hidden = !visible
  }

  refreshAgentLinks() {
    if (!this.agentLinks) return
    const { links, path } = this.agentLinks
    for (const [id, link] of links) setText(link, this.agentName?.(id, path) ?? id)
  }

  private updateAgentLinks(item?: ThreadItem) {
    const targets = subagentTargets(item)
    if (!this.agentLinks && !targets.length) return
    if (!this.agentLinks) {
      const list = element('ul', 'subagent-links')
      this.node.append(list)
      this.agentLinks = { list, links: new Map() }
    }
    const { list, links } = this.agentLinks
    this.agentLinks.path = item?.type === 'subAgentActivity' ? item.agentPath : undefined
    const previous = [...links.keys()]
    if (targets.length !== previous.length || targets.some((id, index) => id !== previous[index])) {
      const rows = []
      const ordered = new Map<string, HTMLAnchorElement>()
      for (const id of targets) {
        const link = links.get(id) ?? element('a')
        link.href = threadHash(id)
        const row = element('li')
        row.append(link)
        rows.push(row)
        ordered.set(id, link)
      }
      list.replaceChildren(...rows)
      this.agentLinks.links = ordered
    }
    list.hidden = !targets.length
    this.refreshAgentLinks()
  }

  update(view: ItemView, turn?: TurnMetadata, turnId?: string) {
    const type = view.item?.type ?? view.stream ?? 'unknown'
    if (!this.renderer || type !== this.node.dataset.type) {
      this.dispose()
      this.events = new AbortController()
      this.node.hidden = false
      this.node.dataset.type = type
      this.node.replaceChildren()
      this.groupDetails = undefined
      this.agentLinks = undefined
      this.planMode = undefined
      const hasCopyFooter = type === 'userMessage' || type === 'agentMessage' || type === 'plan'
      const footer = element('footer', hasCopyFooter ? 'message-footer' : 'item-time')
      const { signal } = this.events
      const owner = [turnId, type, view.id]
      switch (type) {
        case 'userMessage':
        case 'agentMessage': {
          this.renderer = type === 'userMessage'
            ? userMessage(this.node, footer, signal, this.markdown, owner, this.inspectFile, this.files)
            : agentMessage(this.node, footer, signal, this.markdown, owner, this.references, this.files)
          break
        }
        case 'contextCompaction':
          titled(this.node, view.completed ? 'Context compacted' : 'Compacting context')
          this.renderer = current => {
            const heading = this.node.firstElementChild as HTMLElement
            setText(heading, current.completed ? 'Context compacted' : 'Compacting context')
          }
          break
        case 'enteredReviewMode':
        case 'exitedReviewMode':
          titled(this.node, type === 'enteredReviewMode' ? 'Code review' : 'Review ended')
          this.renderer = () => {}
          break
        case 'imageView': this.renderer = imageView(this.node, signal, this.files); break
        case 'plan': this.renderer = proposedPlan(this.node, footer, signal, this.markdown, owner, this.files); break
        case 'reasoning': this.renderer = reasoning(this.node, signal, this.markdown); break
        case 'commandExecution': this.renderer = commandExecution(this.node, signal, this.loadOutput); break
        case 'mcpToolCall': this.renderer = mcpToolCall(this.node, signal, this.loadOutput); break
        case 'fileChange': this.renderer = fileChanges(this.node, signal); break
        default:
          titled(this.node, type === 'unknown' ? 'Item' : type)
          this.renderer = current => {
            const text = groupedOperationDetails(current)
            if (!this.groupDetails && text) {
              this.groupDetails = element('p', 'execution-metadata operation-metadata')
              this.node.append(this.groupDetails)
            }
            if (this.groupDetails) {
              setText(this.groupDetails, text)
              this.groupDetails.hidden = !text
            }
          }
      }
      if (!hasCopyFooter) this.node.append(footer)
      this.timestamp = new ItemTimestamp(footer)
      if (type === 'userMessage') {
        const badge = element('span', 'message-plan-mode')
        const label = element('strong')
        badge.hidden = true
        label.textContent = 'Plan'
        badge.append(label)
        this.planMode = badge
        footer.append(badge)
      }
    }
    this.renderer(view)
    if (type === 'collabAgentToolCall' || type === 'subAgentActivity') this.updateAgentLinks(view.item)
    this.updateMetadata(view, turn)
  }
}
