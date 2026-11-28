import type { AppState } from '../state/app.ts'
import { workspaceChild, workspaceParent } from '../codex/workspace-path.ts'
import { element } from './text-block.ts'

function button(label: string, action: () => void) {
  const node = element('button')
  node.type = 'button'
  node.textContent = label
  node.onclick = action
  return node
}

export function mountWorkspace(app: AppState, target: HTMLElement, input: HTMLInputElement) {
  const known = element('select')
  known.setAttribute('aria-label', 'Workspace starting locations')
  const panel = element('div', 'workspace-browser')
  const location = element('p')
  const directories = element('div', 'workspace-directories')
  directories.setAttribute('role', 'group')
  directories.setAttribute('aria-label', 'Child directories')
  const status = element('p')
  status.setAttribute('role', 'status')
  let currentPath = ''
  let revision = 0
  let inputRevision = 0
  let ownedSession = app.projects

  const browse = button('Browse directory', () => { void load(input.value) })
  const up = button('Parent directory', () => {
    const parent = workspaceParent(currentPath, app.platformFamily)
    if (parent) void load(parent)
  })
  const retry = button('Retry directory', () => { void load(currentPath) })
  const select = button('Use this directory', async () => {
    const request = ++revision
    const originalInput = inputRevision
    const path = currentPath
    select.disabled = true
    status.textContent = 'Validating directory…'
    try {
      await app.selectWorkspace(path)
      if (!owns(request)) return
      if (inputRevision !== originalInput) {
        status.textContent = 'The directory is available. Your edited path was kept.'
        return
      }
      input.value = path
      input.focus()
      panel.hidden = true
    } catch (error) {
      if (owns(request)) status.textContent = error instanceof Error ? error.message : 'Could not validate the directory.'
    } finally {
      if (owns(request)) select.disabled = false
    }
  })
  known.onchange = () => {
    if (!known.value) return
    input.value = known.value
    if (!panel.hidden) void load(input.value)
    known.selectedIndex = 0
  }
  panel.append(location, up, select, status, retry, directories)
  target.append(known, browse, panel)

  function owns(request: number) {
    return request === revision && ownedSession === app.projects
  }

  async function load(path: string) {
    const request = ++revision
    const source = document.activeElement
    const restoreFocus = (button: HTMLButtonElement) => {
      if (document.activeElement === source || (document.activeElement === document.body && !source?.isConnected)) button.focus()
    }
    currentPath = path
    panel.hidden = false
    retry.hidden = true
    select.disabled = true
    up.disabled = !workspaceParent(path, app.platformFamily)
    location.textContent = path
    status.textContent = 'Loading directories…'
    directories.replaceChildren()
    try {
      const { entries } = await app.browseWorkspace(path)
      if (!owns(request)) return
      const children = entries.flatMap(entry => {
        const child = entry.isDirectory && workspaceChild(path, entry.fileName, app.platformFamily)
        return child ? [button(entry.fileName, () => { void load(child) })] : []
      })
      directories.append(...children)
      status.textContent = children.length ? '' : 'No child directories.'
      select.disabled = false
      restoreFocus(select)
    } catch (error) {
      if (!owns(request)) return
      status.textContent = `${error instanceof Error ? error.message : 'Could not browse this directory.'} You can still enter an absolute path.`
      retry.hidden = false
      restoreFocus(retry)
    }
  }

  input.addEventListener('input', () => { inputRevision++ })
  function reset(paths: string[], discover = false) {
    const request = ++revision
    const originalInput = inputRevision
    ownedSession = app.projects
    currentPath = ''
    panel.hidden = true
    const choices = [...new Set(paths.filter(Boolean))]
    known.replaceChildren(new Option('Choose a starting location', ''), ...choices.map(path => new Option(path, path)))
    known.hidden = !choices.length
    if (discover && !choices.length && !input.value) {
      void app.initialWorkspace().then(path => {
        if (path && owns(request) && inputRevision === originalInput && !input.value) input.value = path
      })
    }
  }

  reset([])
  return { reset }
}
