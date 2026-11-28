import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import { commandOutputNotice, commandOutputTail, type ItemView } from '../state/conversation.ts'

type ItemType = ThreadItem['type']
type Display = { label: string; body: string }
type Renderers = { [Kind in ItemType]?: (view: ItemView) => Display }

const renderers: Renderers = {
  userMessage: ({ item }) => ({
    label: 'You',
    body: item?.type === 'userMessage'
      ? item.content.map(input => input.type === 'text' ? input.text : `[${input.type}]`).join('\n')
      : '',
  }),
  agentMessage: ({ item, delta }) => ({
    label: 'Codex',
    body: (item?.type === 'agentMessage' ? item.text : '') + delta,
  }),
  commandExecution: ({ item, delta }) => ({
    label: item?.type === 'commandExecution' ? `Command · ${item.status}` : 'Command',
    body: item?.type === 'commandExecution'
      ? [item.command, delta.startsWith(commandOutputNotice) ? delta : commandOutputTail(item.aggregatedOutput ?? '', delta),
        item.exitCode == null ? '' : `Exit code ${item.exitCode}`].filter(Boolean).join('\n')
      : delta,
  }),
  fileChange: ({ item, changes }) => ({
    label: item?.type === 'fileChange' ? `Files · ${item.status}` : 'Files',
    body: (changes ?? (item?.type === 'fileChange' ? item.changes : [])).map(
      change => `${change.kind.type} ${change.path}`,
    ).join('\n'),
  }),
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string) {
  const node = document.createElement(tag)
  if (className) node.className = className
  return node
}

export class ItemElement {
  readonly node = element('article', 'item')
  private readonly label = element('h4')
  private readonly text = element('pre')

  constructor() {
    this.node.append(this.label, this.text)
  }

  update(view: ItemView) {
    const type = view.item?.type ?? view.stream ?? (view.changes ? 'fileChange' : undefined)
    const render = type && Object.hasOwn(renderers, type) ? renderers[type] : undefined
    const display = render?.(view) ?? { label: type ?? 'Item', body: '' }
    this.node.dataset.type = type ?? 'unknown'
    this.label.textContent = display.label
    this.text.textContent = display.body
    this.text.hidden = !display.body
  }
}
