import type { AppState } from '../state/app.ts'
import { threadHash } from '../state/thread-route.ts'
import { byId } from './elements.ts'
import { element } from './items.ts'
import { setText } from './text-block.ts'

export function mountSubagents(app: AppState) {
  const toggle = byId<HTMLButtonElement>('show-subagents')
  const count = byId('subagents-count')
  const parent = byId<HTMLAnchorElement>('back-to-parent')
  const panel = byId('subagents')
  const status = byId('subagents-status')
  const retry = byId<HTMLButtonElement>('retry-subagents')
  const list = byId('subagent-rows')
  const rendered = new Map<string, ReturnType<typeof createRow>>()
  toggle.onclick = () => app.toggleSubagents()
  retry.onclick = () => {
    toggle.focus({ preventScroll: true })
    void app.loadSubagents()
  }

  function createRow(id: string) {
    const node = element('li')
    const heading = element('div', 'subagent-row-heading')
    const link = element('a')
    link.href = threadHash(id)
    const state = element('span')
    const result = element('p', 'subagent-excerpt')
    heading.append(link, state)
    node.append(heading, result)
    return { node, link, state, result }
  }

  return () => {
    const { open, status: phase } = app.subagents
    const rows = app.subagentRows
    const parentId = app.parentThreadId
    parent.hidden = !parentId
    if (parentId) parent.href = threadHash(parentId)
    toggle.hidden = !app.activeId
    toggle.disabled = !open && app.connection !== 'connected'
    toggle.setAttribute('aria-expanded', String(open))
    const countText = rows === undefined ? '' : `(${rows.length})`
    setText(count, countText)
    count.hidden = !countText
    toggle.setAttribute('aria-label', countText ? `Subagents ${countText}` : 'Subagents')
    panel.hidden = !open
    if (!open) {
      list.replaceChildren()
      rendered.clear()
      return
    }
    retry.hidden = phase !== 'error'
    retry.disabled = app.connection !== 'connected'
    setText(status, phase === 'error' ? 'Could not load subagents.'
      : phase === 'ready' ? rows?.length ? '' : 'No subagents.' : 'Loading subagents…')
    list.hidden = !rows?.length
    const retained = new Set<string>()
    let next = list.firstElementChild
    for (const { id, name, status, excerpt } of rows ?? []) {
      const row = rendered.get(id) ?? createRow(id)
      retained.add(id)
      rendered.set(id, row)
      setText(row.link, name)
      setText(row.state, status)
      setText(row.result, excerpt ?? '')
      row.result.hidden = !excerpt
      if (row.node !== next) list.insertBefore(row.node, next)
      next = row.node.nextElementSibling
    }
    for (const [id, row] of rendered) {
      if (retained.has(id)) continue
      row.node.remove()
      rendered.delete(id)
    }
  }
}
