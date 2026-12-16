import { standby } from './standby.ts'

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
  if (standby.active) return false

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

export function copyAction(actionLabel: string, value: () => string, signal: AbortSignal) {
  const bar = element('div', 'text-block-bar')
  const feedback = element('span', 'visually-hidden')
  const button = element('button', 'icon-button copy-action')
  const copyIcon = element('span', 'ui-icon icon-copy')
  const checkIcon = element('span', 'ui-icon icon-check')
  let animations: Animation[] = []
  feedback.setAttribute('role', 'status')
  button.type = 'button'
  copyIcon.setAttribute('aria-hidden', 'true')
  checkIcon.setAttribute('aria-hidden', 'true')
  button.append(copyIcon, checkIcon)
  button.title = actionLabel
  button.setAttribute('aria-label', actionLabel)
  button.onclick = async () => {
    const copied = await copyText(value(), button.closest<HTMLElement>('dialog[open]') ?? undefined)
    if (signal.aborted || !bar.isConnected || standby.active) return

    for (const animation of animations) animation.cancel()
    animations = []
    feedback.classList.toggle('visually-hidden', copied)
    feedback.textContent = copied ? 'Copied' : 'Could not copy. Select the text to copy manually.'
    if (!copied) return

    const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 3000
    const timing = { delay: 1000, duration, fill: 'backwards' } as const
    animations = [
      copyIcon.animate({ opacity: [0, 1] }, timing),
      checkIcon.animate({ opacity: [1, 0] }, timing),
    ]
  }
  bar.append(feedback, button)
  return bar
}

export function copyableBlock(
  label: string, text: HTMLElement, value: () => string, signal: AbortSignal,
  { actionLabel = `Copy ${label}`, copyInHeading = false } = {},
) {
  const node = element('div', 'text-block')
  const heading = element('div', 'text-block-heading')
  const name = element('span', 'text-block-label')
  name.textContent = label
  heading.append(name)
  node.append(heading, text)
  const actions = copyInHeading ? heading : node
  actions.append(copyAction(actionLabel, value, signal))
  return node
}
