import { isThreadId } from '../codex/wire.ts'
import type { AppState, ThreadAction } from '../state/app.ts'
import { threadHash } from '../state/thread-route.ts'
import { decorativeIcon, onPrimaryLink, updateChildren } from './elements.ts'
import { element, setText } from './text-block.ts'

const menuActions = {
  rename: { label: 'Rename', icon: 'pencil' },
  pin: { label: 'Pin', icon: 'pin' },
  unpin: { label: 'Unpin', icon: 'pinned-off' },
  archive: { label: 'Archive', icon: 'archive' },
  restore: { label: 'Restore', icon: 'archive-off' },
  read: { label: 'Mark as read', icon: 'mail-opened' },
  unread: { label: 'Mark as unread', icon: 'mail' },
} satisfies Partial<Record<ThreadAction, { label: string; icon: string }>>

export function mountThreadMenu(app: AppState, mobile: MediaQueryList, select: (id: string) => void,
  act: (id: string, source: HTMLButtonElement, action?: ThreadAction) => void,
) {
  const menu = element('div', 'thread-menu')
  menu.id = 'thread-menu'
  menu.popover = 'manual'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', 'Thread actions')
  const related = element('div', 'related-thread-menu')
  related.id = 'related-thread-menu'
  related.tabIndex = -1
  related.setAttribute('role', 'menu')
  related.setAttribute('aria-label', 'Related threads')
  related.hidden = true
  document.body.append(menu)
  let target: { id: string; source: HTMLButtonElement; store: AppState['threadLists']; endpoint: string; selection: string | null } | undefined
  let submenu = false
  let signature = ''
  let relatedSignature = ''
  let placement: { key: string; x: number; y: number; height: number } | undefined
  let relatedButton: HTMLButtonElement | undefined
  const mainButtons = new Map<string, HTMLButtonElement>()
  const relatedLinks = new Map<string, ReturnType<typeof createRelatedLink>>()
  const backButton = button('Back', back, 'menu-back')
  backButton.dataset.relatedKey = 'back'

  function button(label: string, click: () => void, icon?: string) {
    const node = element('button')
    node.type = 'button'
    node.setAttribute('role', 'menuitem')
    if (icon) node.append(decorativeIcon(icon))
    node.append(document.createTextNode(label))
    node.onclick = click
    return node
  }

  function mainButton(key: string, create: () => HTMLButtonElement) {
    const node = mainButtons.get(key) ?? create()
    node.dataset.menuKey = key
    mainButtons.set(key, node)
    return node
  }

  function close(focus = false) {
    const source = target?.source
    target = undefined
    submenu = false
    placement = undefined
    menu.hidePopover()
    related.hidden = true
    related.replaceChildren()
    relatedLinks.clear()
    mainButtons.clear()
    source?.setAttribute('aria-expanded', 'false')
    if (app.subagents.open) app.closeSubagents()
    if (focus && source?.isConnected) source.focus({ preventScroll: true })
  }

  function position() {
    if (!target) return
    const edge = 8
    const bounds = target.source.getBoundingClientRect()
    const viewport = window.visualViewport
    const left = viewport?.offsetLeft ?? 0
    const top = viewport?.offsetTop ?? 0
    const width = viewport?.width ?? innerWidth
    const height = viewport?.height ?? innerHeight
    menu.style.maxWidth = related.style.maxWidth = `${width - edge * 2}px`
    const key = JSON.stringify([bounds.top, bounds.bottom, bounds.right, left, top, width, height,
      menu.getBoundingClientRect().width, mobile.matches, submenu && mobile.matches])
    if (placement?.key !== key) {
      menu.style.maxHeight = `${height - edge * 2}px`
      let rect = menu.getBoundingClientRect()
      const below = bounds.bottom + 4
      const belowSpace = top + height - edge - below
      const aboveSpace = bounds.top - 4 - top - edge
      const opensBelow = rect.height <= belowSpace || (rect.height > aboveSpace && belowSpace >= aboveSpace)
      menu.style.maxHeight = `${Math.max(0, Math.min(height - edge * 2, opensBelow ? belowSpace : aboveSpace))}px`
      rect = menu.getBoundingClientRect()
      const x = Math.max(left + edge, Math.min(bounds.right - rect.width, left + width - rect.width - edge))
      const preferredY = opensBelow ? below : bounds.top - rect.height - 4
      const y = Math.max(top + edge, Math.min(preferredY, top + height - rect.height - edge))
      const end = opensBelow ? top + height - edge : Math.min(top + height - edge, bounds.top - 4)
      placement = { key, x, y, height: Math.max(0, end - y) }
    }
    // Loading can grow the menu. Keep known links in place and scroll new rows.
    menu.style.left = `${placement.x}px`
    menu.style.top = `${placement.y}px`
    menu.style.maxHeight = `${placement.height}px`
    if (submenu && !mobile.matches && relatedButton) {
      const anchor = relatedButton.getBoundingClientRect()
      const y = Math.max(top + edge, Math.min(anchor.top, top + height - edge))
      related.style.top = `${y}px`
      related.style.maxHeight = `${top + height - edge - y}px`
      const rect = menu.getBoundingClientRect()
      const subrect = related.getBoundingClientRect()
      related.style.left = `${placement.x + rect.width + subrect.width + 4 <= left + width - edge
        ? placement.x + rect.width + 4 : Math.max(left + edge, placement.x - subrect.width - 4)}px`
    } else related.style.maxHeight = ''
  }

  function items(panel: HTMLElement) {
    return [...panel.querySelectorAll<HTMLElement>('[role=menuitem]')]
      .filter(node => !node.hidden && !(node instanceof HTMLButtonElement && node.disabled))
  }

  function showRelated() {
    if (!target) return
    if (submenu) {
      const first = items(related)[0] ?? related
      first.focus()
      return
    }
    submenu = true
    relatedSignature = ''
    // Known links are rendered before starting the request.
    render()
    if (!target) return
    app.openSubagents(target.id)
    render()
    const first = items(related)[0] ?? related
    first.focus()
  }

  function back() {
    submenu = false
    related.hidden = true
    app.closeSubagents()
    render()
    relatedButton?.focus()
  }

  function createRelatedLink(threadId: string, key: string) {
    const node = element('a')
    node.href = threadHash(threadId)
    node.setAttribute('role', 'menuitem')
    node.dataset.relatedKey = key
    const title = element('span')
    const state = element('small')
    const result = element('small', 'subagent-excerpt')
    node.append(title, state, result)
    onPrimaryLink(node, () => {
      close()
      select(threadId)
    })
    return { node, title, state, result }
  }

  function renderRelated() {
    if (!target || !submenu) return
    const { id } = target
    const parent = app.parentOf(id)
    const source = app.threads.get(id)?.forkedFromId
    const rows = app.subagents.targetId === id ? app.subagentRows : undefined
    const phase = app.subagents.targetId === id ? app.subagents.status : undefined
    const key = JSON.stringify([parent, source, rows, phase, app.connection, mobile.matches])
    if (key === relatedSignature) return
    relatedSignature = key
    const hadFocus = related.contains(document.activeElement)
    const focused = (document.activeElement as HTMLElement)?.dataset.relatedKey
    const nodes: HTMLElement[] = []
    if (mobile.matches) nodes.push(backButton)
    const link = (kind: string, threadId: string, label: string, status?: string, excerpt?: string) => {
      const key = JSON.stringify([kind, threadId])
      const row = relatedLinks.get(key) ?? createRelatedLink(threadId, key)
      relatedLinks.set(key, row)
      setText(row.title, label)
      setText(row.state, status ?? '')
      row.state.hidden = !status
      setText(row.result, excerpt ?? '')
      row.result.hidden = !excerpt
      nodes.push(row.node)
    }
    if (parent) link('parent', parent, 'Back to parent')
    if (isThreadId(source) && source !== id) link('source', source, 'Source conversation')
    for (const row of rows ?? []) link('agent', row.id, row.name, row.status, row.excerpt)
    const status = element('p')
    status.setAttribute('role', 'status')
    status.textContent = phase === 'error' ? 'Could not load related threads.'
      : app.connection !== 'connected' ? 'Connect to load related threads.'
      : phase !== 'ready' ? 'Loading related threads…' : nodes.length === (mobile.matches ? 1 : 0) ? 'No related threads.' : ''
    if (status.textContent) nodes.push(status)
    if (phase === 'error') {
      const retry = button('Retry loading related threads', () => { void app.loadSubagents() })
      retry.dataset.relatedKey = 'retry'
      retry.disabled = app.connection !== 'connected'
      nodes.push(retry)
    }
    updateChildren(related, nodes)
    if (hadFocus) (items(related).find(node => node.dataset.relatedKey === focused) ?? items(related)[0] ?? related).focus({ preventScroll: true })
  }

  function render() {
    if (!target) return
    if (target.store !== app.threadLists || target.endpoint !== app.connectionEndpoint
      || target.selection !== app.activeId || target.source.closest('[inert]') || !target.source.getClientRects().length
      || !target.source.isConnected || !app.threadLists.has(target.id) || app.connection === 'connecting') {
      close()
      return
    }
    const focusedRelated = related.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined
    const { id, source } = target
    const available = app.threadActions(id)
    const pending = app.pendingThreadActions.has(id)
    const unsafe = app.archiveUnsafe(id)
    const key = JSON.stringify([available, pending, unsafe, submenu, mobile.matches])
    if (key !== signature) {
      signature = key
      const focused = (document.activeElement as HTMLElement)?.dataset.menuKey
      const nodes: HTMLElement[] = []
      relatedButton = mainButton('related', () => {
        const node = button('Related threads', showRelated, 'git-fork')
        node.append(decorativeIcon('menu-forward'))
        node.setAttribute('aria-haspopup', 'menu')
        node.setAttribute('aria-controls', related.id)
        return node
      })
      relatedButton.setAttribute('aria-expanded', String(submenu))
      nodes.push(relatedButton)
      for (const action of ['rename', app.threadLists.isPinned(id) ? 'unpin' : 'pin',
        app.threadLists.archiveState(id) ? 'restore' : 'archive',
        app.threadLists.readState(id)?.firstUnread ? 'read' : 'unread'] as const) {
        const { label, icon } = menuActions[action]
        const node = mainButton(action, () => button(label, () => {
          if (!target || !app.threadActions(id).includes(action)) return
          close(true)
          act(id, source, action)
        }, icon))
        node.disabled = pending || !available.includes(action) || (action === 'archive' && unsafe)
        nodes.push(node)
      }
      const properties = mainButton('properties', () => button('Properties', () => {
        if (!target || target.id !== id) return
        close()
        act(id, source)
      }, 'info-circle'))
      nodes.push(properties)
      for (const node of nodes) node.hidden = submenu && mobile.matches
      updateChildren(menu, [...nodes, related])
      if (focused) (items(menu).find(node => node.dataset.menuKey === focused) ?? items(menu)[0])?.focus({ preventScroll: true })
    }
    related.hidden = !submenu
    if (focusedRelated?.isConnected) focusedRelated.focus({ preventScroll: true })
    renderRelated()
    position()
  }

  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (event.key === 'ArrowLeft' && submenu) { event.preventDefault(); back(); return }
    if (event.key === 'ArrowRight' && document.activeElement === relatedButton) {
      event.preventDefault(); showRelated(); return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const panel = submenu && related.contains(document.activeElement) ? related : menu
    const choices = items(panel).filter(node => panel === related || !related.contains(node))
    const index = choices.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
      : (index + (event.key === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length
    choices[next]?.focus()
  })
  document.addEventListener('pointerdown', event => {
    if (target && event.target instanceof Node && !menu.contains(event.target) && !target.source.contains(event.target)) close()
  }, { capture: true })
  document.addEventListener('focusin', event => {
    if (target && event.target instanceof Node && !menu.contains(event.target) && !target.source.contains(event.target)) close()
  })
  window.addEventListener('resize', position)
  window.visualViewport?.addEventListener('resize', position)
  window.addEventListener('scroll', event => { if (!(event.target instanceof Node) || !menu.contains(event.target)) position() }, true)
  mobile.addEventListener('change', render)

  return {
    close, render,
    open(id: string, source: HTMLButtonElement) {
      if (target?.source === source) { close(); return }
      close()
      target = { id, source, store: app.threadLists, endpoint: app.connectionEndpoint, selection: app.activeId }
      signature = relatedSignature = ''
      source.setAttribute('aria-expanded', 'true')
      source.setAttribute('aria-controls', menu.id)
      menu.showPopover()
      render()
      items(menu)[0]?.focus()
    },
  }
}
