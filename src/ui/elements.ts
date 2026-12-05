export function byId<T extends HTMLElement>(id: string) {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing #${id}`)
  return node as T
}

export function decorativeIcon(name: string) {
  const icon = document.createElement('span')
  icon.className = `ui-icon icon-${name}`
  icon.setAttribute('aria-hidden', 'true')
  return icon
}

type Choice = { label: string; value: string }

export function options(select: HTMLSelectElement, choices: Choice[], selected = '') {
  // Keep controls and their options stable during unrelated thread and turn updates.
  if (select.options.length !== choices.length || choices.some((choice, index) =>
    select.options[index]?.value !== choice.value || select.options[index]?.text !== choice.label)) {
    select.replaceChildren(...choices.map(({ label, value }) => new Option(label, value)))
  }
  if (select.value !== selected) select.value = selected
}

export function onPrimaryLink(link: HTMLAnchorElement, activate: () => void) {
  link.onclick = event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    activate()
  }
}

export function updateChildren(parent: HTMLElement, nodes: readonly HTMLElement[]) {
  const visible = new Set(nodes)
  for (const child of Array.from(parent.children)) {
    if (!visible.has(child as HTMLElement)) child.remove()
  }
  let cursor = parent.firstElementChild
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextElementSibling
    else parent.insertBefore(node, cursor)
  }
}
