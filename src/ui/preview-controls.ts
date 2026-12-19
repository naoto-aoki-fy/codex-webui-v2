import { element } from './text-block.ts'

export type PreviewOwner = readonly (string | number | undefined)[]

export function previewButton(label: string, icon?: string) {
  const node = element('button', icon && 'icon-button')
  node.type = 'button'
  if (icon) {
    const symbol = element('span', `ui-icon icon-${icon}`)
    symbol.setAttribute('aria-hidden', 'true')
    node.append(symbol)
    node.title = label
    node.setAttribute('aria-label', label)
  } else node.textContent = label
  return node
}

export function previewDialog(label: string, title: string, closeLabel: string, scrollLabel: string) {
  const dialog = element('dialog', 'preview-dialog')
  dialog.setAttribute('aria-label', label)
  const header = element('div', 'preview-dialog-heading')
  const heading = element('h2')
  heading.textContent = title
  const close = previewButton(closeLabel, 'close')
  close.autofocus = true
  close.onclick = () => dialog.close()
  header.append(heading, close)
  const scroll = element('div', 'preview-dialog-scroll')
  scroll.tabIndex = 0
  scroll.setAttribute('role', 'region')
  scroll.setAttribute('aria-label', scrollLabel)
  dialog.append(header, scroll)
  return { dialog, close, scroll }
}

export class PreviewSelections {
  private readonly sources = new Map<string, string>()
  scope?: string

  source(owner: PreviewOwner, position: string, language: string, input: string) {
    const key = this.scope && JSON.stringify([this.scope, owner, position, language])
    return {
      selected: !!key && this.sources.get(key) === input,
      change: (selected: boolean) => {
        if (!key) return
        this.sources.delete(key)
        if (selected) this.sources.set(key, input)
        if (this.sources.size > 64) this.sources.delete(this.sources.keys().next().value!)
      },
    }
  }
}
