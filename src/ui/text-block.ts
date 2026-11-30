export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string) {
  const node = document.createElement(tag)
  if (className) node.className = className
  return node
}

export function setText(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text
}

export function scrollableText(label: string) {
  const node = element('pre', 'scrollable-text')
  node.tabIndex = 0
  node.setAttribute('aria-label', label)
  return node
}

export async function writeClipboard(text: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Clipboard permission can be denied even in a secure context.
  }
  return false
}

export async function copyText(text: string, container?: HTMLElement) {
  if (await writeClipboard(text)) return true

  const field = element('textarea', 'clipboard-field')
  const focused = document.activeElement
  field.value = text
  field.readOnly = true
  // The textarea normalizes newlines. Use the original payload for the copy event.
  field.addEventListener('copy', event => {
    if (!event.clipboardData) return
    event.clipboardData.setData('text/plain', text)
    event.preventDefault()
  }, { once: true })
  const parent = container ?? document.body
  parent.append(field)
  field.focus({ preventScroll: true })
  field.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    field.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}

export function copyAction(
  actionLabel: string, value: () => string, signal: AbortSignal, label?: string,
) {
  const bar = element('div', 'text-block-bar')
  const feedback = element('span')
  const button = element('button')
  if (label) {
    const title = element('span')
    title.textContent = label
    bar.append(title)
  }
  feedback.setAttribute('role', 'status')
  button.type = 'button'
  const icon = element('span', 'ui-icon icon-copy')
  icon.setAttribute('aria-hidden', 'true')
  button.append(icon, 'Copy')
  button.setAttribute('aria-label', actionLabel)
  button.onclick = async () => {
    const copied = await copyText(value())
    if (!signal.aborted && bar.isConnected) {
      feedback.textContent = copied ? 'Copied' : 'Could not copy. Select the text to copy manually.'
    }
  }
  bar.append(button, feedback)
  return bar
}

export function copyableBlock(
  label: string, text: HTMLElement, value: () => string, signal: AbortSignal, actionLabel = `Copy ${label}`,
) {
  const node = element('div', 'text-block')
  node.append(copyAction(actionLabel, value, signal, label), text)
  return node
}
