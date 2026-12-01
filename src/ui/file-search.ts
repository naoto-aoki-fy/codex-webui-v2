import { filePathReference, workspaceSearchPath } from '../codex/workspace-path.ts'
import { RpcRemoteError } from '../rpc/client.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { standby } from './standby.ts'
import { element } from './text-block.ts'

export function workspaceScope(app: AppState) {
  return JSON.stringify([app.connectionEndpoint, app.activeId, app.workspaceCwd])
}

type Result = { path: string; label: string }
type SearchUpdate = (status: string, files?: Result[]) => void

export class FileSearch {
  private revision = 0
  private timer?: ReturnType<typeof setTimeout>
  private readonly token = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16)).join('-')

  constructor(private readonly app: AppState, private readonly update: SearchUpdate) {}

  retire() {
    this.revision++
    clearTimeout(this.timer)
  }

  search(query: string) {
    this.retire()
    const { app, revision } = this
    if (!query) {
      this.update('')
      return
    }
    const session = app.projects
    const scope = workspaceScope(app)
    const root = app.workspaceCwd
    if (!root || app.connection !== 'connected') {
      this.update('Workspace search is unavailable for this conversation.')
      return
    }
    const current = () => revision === this.revision && app.projects === session
      && app.connection === 'connected' && workspaceScope(app) === scope
    this.update('Searching workspace…')
    this.timer = setTimeout(async () => {
      if (!current()) return
      try {
        const { files } = await app.searchWorkspace(query, this.token)
        if (!current()) return
        const results = files.filter(file => file.root === root && file.match_type === 'file').slice(0, 30)
          .flatMap(file => {
            const path = workspaceSearchPath(root, file.path, app.platformFamily)
            return path ? [{ path, label: file.path }] : []
          })
        this.update(results.length ? '' : 'No workspace files matched.', results)
      } catch (error) {
        if (current()) this.update(error instanceof RpcRemoteError && error.code === -32601
          ? 'Native file search is unavailable on this App Server.' : 'File search failed. Edit the query to try again.')
      }
    }, 180)
  }
}

export function insertPath(draft: HTMLTextAreaElement, path: string, start = draft.selectionStart, end = draft.selectionEnd) {
  const prefix = start && !/\s/.test(draft.value[start - 1]) ? ' ' : ''
  const suffix = !draft.value[end] || !/\s/.test(draft.value[end]) ? ' ' : ''
  draft.setRangeText(prefix + filePathReference(path) + suffix, start, end, 'end')
  draft.dispatchEvent(new Event('input', { bubbles: true }))
  draft.focus()
}

export function mountFileCompletion(app: AppState, draft: HTMLTextAreaElement, newThread: () => boolean) {
  const panel = byId('file-completion')
  const list = byId('completion-files')
  const feedback = byId('completion-status')
  let selection: { start: number; end: number; query: string } | undefined
  let composing = false
  let active = -1
  let previousScope = workspaceScope(app)
  let session = app.projects
  let buttons: HTMLButtonElement[] = []
  const search = new FileSearch(app, (status, files) => {
    feedback.textContent = status
    active = -1
    buttons = (files ?? []).map(({ label, path }) => {
      const button = element('button')
      button.type = 'button'
      button.textContent = label
      button.onpointerdown = event => { if (event.pointerType === 'mouse') event.preventDefault() }
      button.onclick = () => {
        const target = selection
        if (newThread() || !target || app.projects !== session || workspaceScope(app) !== previousScope) return
        clear()
        insertPath(draft, path, target.start, target.end)
      }
      return button
    })
    list.replaceChildren(...buttons)
    panel.hidden = !status && !buttons.length
  })

  function clear() {
    search.retire()
    selection = undefined
    panel.hidden = true
    list.replaceChildren()
    buttons = []
    feedback.textContent = ''
  }

  function refresh() {
    if (standby.active) return
    if (newThread() || composing || document.activeElement !== draft || !app.canAttach || draft.selectionStart !== draft.selectionEnd) {
      clear()
      return
    }
    const end = draft.selectionEnd
    const token = /(?:^|\s)@([^\s@]{0,128})$/.exec(draft.value.slice(Math.max(0, end - 131), end))
    if (token && draft.value[end] && !/\s/.test(draft.value[end])) {
      clear()
      return
    }
    if (!token) {
      clear()
      return
    }
    const query = token[1]
    const start = end - query.length - 1
    if (selection?.start === start && selection.query === query) return
    selection = { start, end, query }
    if (query) search.search(query)
    else {
      search.search('')
      feedback.textContent = 'Type a filename to insert a path reference.'
      panel.hidden = false
    }
  }

  draft.addEventListener('input', refresh)
  draft.addEventListener('click', refresh)
  draft.addEventListener('select', refresh)
  draft.addEventListener('compositionstart', () => { composing = true; clear() })
  draft.addEventListener('compositionend', () => { composing = false; refresh() })
  const dismissOutside = (event: Event) => {
    if (selection && event.target instanceof Node && !draft.contains(event.target) && !panel.contains(event.target)) {
      clear()
    }
  }
  document.addEventListener('pointerdown', dismissOutside, true)
  document.addEventListener('focusin', dismissOutside, true)
  draft.addEventListener('keydown', event => {
    if (event.isComposing || composing || panel.hidden || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'Escape') {
      clear()
      event.preventDefault()
    } else if (buttons.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const direction = event.key === 'ArrowDown' ? 1 : -1
      if (active >= 0) buttons[active].removeAttribute('data-active')
      active = active < 0 && direction < 0 ? buttons.length - 1 : (active + direction + buttons.length) % buttons.length
      buttons[active].dataset.active = 'true'
      feedback.textContent = buttons[active].textContent
      buttons[active].scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'Enter' && active >= 0) {
      event.preventDefault()
      buttons[active].click()
    }
  })
  draft.addEventListener('keyup', event => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) refresh()
  })

  return { clear, render: () => {
    const scope = workspaceScope(app)
    if (newThread() || scope !== previousScope || app.projects !== session || !app.canAttach) {
      previousScope = scope
      session = app.projects
      clear()
    } else if (selection && draft.value.slice(selection.start, selection.end) !== '@' + selection.query) clear()
  } }
}
