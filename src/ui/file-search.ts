import { filePathReference, workspaceSearchPath } from '../codex/workspace-path.ts'
import { RpcRemoteError } from '../rpc/client.ts'
import type { AppState } from '../state/app.ts'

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

export function insertPath(draft: HTMLTextAreaElement, path: string) {
  const { selectionStart: start, selectionEnd: end } = draft
  const prefix = start && !/\s/.test(draft.value[start - 1]) ? ' ' : ''
  const suffix = !draft.value[end] || !/\s/.test(draft.value[end]) ? ' ' : ''
  draft.setRangeText(prefix + filePathReference(path) + suffix, start, end, 'end')
  draft.dispatchEvent(new Event('input', { bubbles: true }))
  draft.focus()
}
