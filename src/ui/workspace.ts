import { standby } from './standby.ts'
import { mountFilePreview } from './file-preview.ts'
import type { MarkdownView } from './markdown.ts'
import type { AppState } from '../state/app.ts'
import { workspaceChild, workspaceParent, workspaceRelative } from '../codex/workspace-path.ts'
import { copyText, element } from './text-block.ts'
import { RpcRemoteError } from '../rpc/client.ts'
import type { FsReadDirectoryEntry } from '../protocol/generated/v2/FsReadDirectoryEntry.ts'
import { byId } from './elements.ts'
import { FileSearch, insertPath, workspaceScope } from './file-search.ts'

function button(label: string, action: () => void) {
  const node = element('button')
  node.type = 'button'
  node.textContent = label
  node.onclick = action
  return node
}

function workspaceEntries(entries: FsReadDirectoryEntry[], path: string, platform: string) {
  return entries.flatMap(entry => {
    const child = workspaceChild(path, entry.fileName, platform)
    return child ? [{ ...entry, path: child }] : []
  })
}

export function mountWorkspace(app: AppState, target: HTMLElement, input: HTMLInputElement,
  { applyOnBrowse = false, useDefault = (path: string) => { input.value = path } } = {},
) {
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
  const select = applyOnBrowse ? button('Close directory browser', close) : button('Use this directory', async () => {
    const request = ++revision
    const originalInput = inputRevision
    const path = currentPath
    select.disabled = true
    status.textContent = 'Validating directory…'
    try {
      await app.selectWorkspace(path)
      standby.render(() => {
        if (!owns(request)) return
        select.disabled = false
        if (inputRevision !== originalInput) {
          status.textContent = 'The directory is available. Your edited path was kept.'
          return
        }
        setPath(path)
        close()
      })
    } catch (error) {
      standby.render(() => {
        if (!owns(request)) return
        status.textContent = error instanceof Error ? error.message : 'Could not validate the directory.'
        select.disabled = false
      })
    }
  })
  known.onchange = () => {
    if (!known.value) return
    setPath(known.value)
    if (!panel.hidden) void load(input.value)
    known.selectedIndex = 0
  }
  panel.append(location, up, select, status, retry, directories)
  target.append(known, browse, panel)

  function setPath(path: string) {
    input.value = path
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function close() {
    revision++
    input.focus()
    panel.hidden = true
  }

  function owns(request: number) {
    return request === revision && ownedSession === app.projects
  }

  async function load(path: string) {
    const request = ++revision
    const originalInput = inputRevision
    const source = document.activeElement
    const restoreFocus = (button: HTMLButtonElement) => {
      if (document.activeElement === source || (document.activeElement === document.body && !source?.isConnected)) button.focus()
    }
    currentPath = path
    panel.hidden = false
    retry.hidden = true
    select.disabled = !applyOnBrowse
    up.disabled = !workspaceParent(path, app.platformFamily)
    location.textContent = path
    status.textContent = 'Loading directories…'
    directories.replaceChildren()
    try {
      const { entries } = await app.browseWorkspace(path)
      if (!owns(request)) return
      const children = workspaceEntries(entries, path, app.platformFamily).filter(entry => entry.isDirectory)
      function showPage(start: number, focus = false) {
        if (!owns(request)) return
        const end = Math.min(start + 100, children.length)
        directories.replaceChildren(...children.slice(start, end)
          .map(entry => button(entry.fileName, () => { void load(entry.path) })))
        if (start) directories.append(button('Previous directories', () => showPage(start - 100, true)))
        if (end < children.length) directories.append(button('Next directories', () => showPage(end, true)))
        status.textContent = children.length > 100 ? `Directories ${start + 1}–${end} of ${children.length}`
          : children.length ? '' : 'No child directories.'
        if (focus) directories.querySelector('button')?.focus()
      }
      standby.render(() => {
        if (!owns(request)) return
        if (applyOnBrowse && input.value !== path && inputRevision === originalInput && !input.matches(':disabled')) {
          setPath(path)
        }
        showPage(0)
        select.disabled = false
        restoreFocus(select)
      })
    } catch (error) {
      standby.render(() => {
        if (!owns(request)) return
        status.textContent = `${error instanceof Error ? error.message : 'Could not browse this directory.'} You can still enter an absolute path.`
        retry.hidden = false
        restoreFocus(retry)
      })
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
        standby.render(() => {
          if (path && owns(request) && inputRevision === originalInput && !input.value) useDefault(path)
        })
      })
    }
  }

  reset([])
  return { reset }
}

function workspaceError(error: unknown, subject: string) {
  if (error instanceof RpcRemoteError && error.permissionDenied) return `Permission denied while reading ${subject}.`
  return error instanceof Error ? error.message : `Could not read ${subject}.`
}

export function mountWorkspaceFiles(app: AppState, draft: HTMLTextAreaElement, markdown: MarkdownView) {
  const opener = byId<HTMLButtonElement>('workspace-files')
  const dialog = byId<HTMLDialogElement>('workspace-files-dialog')
  const pathForm = byId<HTMLFormElement>('workspace-path-form')
  const pathInput = byId<HTMLInputElement>('workspace-path')
  const shortcuts = byId<HTMLSelectElement>('workspace-shortcuts')
  const location = byId('workspace-location')
  const list = byId('workspace-files-list')
  const status = byId('workspace-status')
  const pages = byId('workspace-pages')
  const detail = byId('workspace-detail')
  const results = byId('workspace-search-results')
  const query = byId<HTMLInputElement>('workspace-search')
  const searchStatus = byId('workspace-search-status')
  let session = app.projects
  let scope = ''
  let currentPath = ''
  let directoryRevision = 0
  let fileRevision = 0
  let inserted = false
  let fileOperation: AbortController | undefined
  let returnFocus: HTMLElement = opener
  const capabilityStatus = byId('workspace-capability')
  const recheck = button('Recheck Python', () => {
    void checkPython(true)
    if (filePath) void inspect(filePath)
  })
  capabilityStatus.after(recheck)
  let filePath = ''

  async function checkPython(refresh = false) {
    const fs = app.workspaceFilesystem
    if (!fs) return
    recheck.disabled = true
    capabilityStatus.textContent = 'Checking Python on App Server…'
    const capabilities = await fs.check(refresh)
    if (!owns() || app.workspaceFilesystem !== fs) return
    capabilityStatus.textContent = capabilities.message
    recheck.disabled = false
  }
  const parent = button('Parent directory', () => {
    const path = workspaceParent(currentPath, app.platformFamily)
    if (path) void load(path)
  })
  const refresh = button('Refresh directory', () => { void load(currentPath) })
  byId('workspace-directory-actions').append(parent, refresh)

  const search = new FileSearch(app, (message, files) => {
    searchStatus.textContent = message
    results.replaceChildren(...(files ?? []).map(({ label, path }) =>
      button(label, () => { void inspect(path) })))
  })

  const owns = () => dialog.open && app.connection === 'connected'
    && app.projects === session && workspaceScope(app) === scope
  const copy = (label: string, value: string, feedback: HTMLElement, current: () => boolean) =>
    button(label, async () => {
      const copied = await copyText(value, dialog)
      if (current()) feedback.textContent = copied ? 'Copied' : 'Could not copy. Select the displayed path to copy it.'
    })

  async function load(path: string) {
    const request = ++directoryRevision
    const current = () => request === directoryRevision && owns()
    const focused = document.activeElement
    fileRevision++
    fileOperation?.abort()
    filePath = ''
    detail.replaceChildren()
    currentPath = path
    pathInput.value = path
    location.textContent = path
    parent.disabled = !workspaceParent(path, app.platformFamily)
    refresh.disabled = !path
    list.replaceChildren()
    pages.replaceChildren()
    status.textContent = path ? 'Loading directory…' : 'Enter an absolute path on the App Server host.'
    if (!path) return
    if (focused && !focused.isConnected) location.focus()
    try {
      const { entries } = await app.browseWorkspace(path)
      if (!current()) return
      const rows = workspaceEntries(entries, path, app.platformFamily)
      const pageSize = 100
      function showPage(start: number, moveFocus = false) {
        if (!current()) return
        list.replaceChildren(...rows.slice(start, start + pageSize).map(entry => {
          const kind = entry.isDirectory ? 'Directory' : entry.isFile ? 'File' : 'Other entry'
          const row = element('div', 'workspace-entry')
          row.append(button(`${kind} · ${entry.fileName}`, () => {
            if (entry.isDirectory) void load(entry.path)
            else void inspect(entry.path)
          }))
          if (entry.isDirectory) {
            const info = button('Details', () => { void inspect(entry.path) })
            info.setAttribute('aria-label', `Details for ${entry.fileName}`)
            row.append(info)
          }
          return row
        }))
        const end = Math.min(rows.length, start + pageSize)
        status.textContent = rows.length > pageSize ? `Entries ${start + 1}–${end} of ${rows.length}`
          : rows.length ? '' : 'No entries.'
        pages.replaceChildren()
        if (start) pages.append(button('Previous entries', () => showPage(start - pageSize, true)))
        if (end < rows.length) pages.append(button('Next entries', () => showPage(end, true)))
        list.scrollTop = 0
        if (moveFocus) list.querySelector('button')?.focus()
      }
      showPage(0)
    } catch (error) {
      if (current()) status.textContent = workspaceError(error, 'the directory')
    }
  }

  async function inspect(path: string) {
    fileOperation?.abort()
    const controller = fileOperation = new AbortController()
    filePath = path
    const request = ++fileRevision
    const current = () => !controller.signal.aborted && request === fileRevision && owns()
    const heading = element('h3')
    heading.textContent = 'File details'
    heading.tabIndex = -1
    const absolute = element('p')
    absolute.textContent = path
    const summary = element('p')
    summary.setAttribute('role', 'status')
    summary.textContent = 'Loading metadata…'
    const feedback = element('p')
    feedback.setAttribute('role', 'status')
    const actions = element('div', 'dialog-actions workspace-file-actions')
    const copyActions = element('div', 'dialog-actions')
    copyActions.append(copy('Copy absolute path', path, feedback, current))
    const relative = workspaceRelative(app.workspaceCwd, path, app.platformFamily)
    if (relative) copyActions.append(copy('Copy workspace-relative path', relative, feedback, current))
    if (app.canAttach) actions.append(button('Insert path reference', () => {
      if (!current() || !app.canAttach) return
      inserted = true
      dialog.close()
      insertPath(draft, path)
    }))
    detail.replaceChildren(heading, absolute, summary, actions, copyActions, feedback)
    heading.focus()
    try {
      const meta = await app.fileMetadata(path, controller.signal)
      if (!current()) return
      const type = meta.isDirectory ? 'Directory' : meta.isFile ? 'Regular file' : 'Other entry'
      const modified = new Date(meta.modifiedAtMs)
      const stamp = meta.modifiedAtMs && Number.isFinite(+modified) ? ` · Modified ${modified.toLocaleString()}` : ''
      summary.textContent = `${meta.isSymlink ? 'Symbolic link · ' : ''}${type}${stamp}`
      if (meta.isDirectory) actions.append(button('Open directory', () => { void load(path) }))
      else if (app.workspaceFilesystem) {
        mountFilePreview(app.workspaceFilesystem, path, dialog, detail, controller.signal, markdown)
      }
    } catch (error) {
      if (!current()) return
      summary.textContent = workspaceError(error, 'file metadata')
      actions.append(button('Retry metadata', () => { void inspect(path) }))
    }
  }

  function open(historyPath?: string, trigger: HTMLElement = opener) {
    if (app.connection !== 'connected' || !app.activeId) return
    returnFocus = trigger
    scope = workspaceScope(app)
    session = app.projects
    const id = app.activeId
    const project = app.threads.get(id)?.projectId
    const paths = [app.workspaceCwd, ...(project ? app.projects.records.get(project)?.roots.map(root => root.path) ?? [] : []),
      app.lastWorkspace]
    function addShortcut(path: string) {
      if (path && !Array.from(shortcuts.options).some(option => option.value === path)) {
        shortcuts.add(new Option(path, path))
      }
    }
    shortcuts.replaceChildren(new Option('Choose a starting location', ''))
    paths.forEach(addShortcut)
    query.value = ''
    query.disabled = !app.workspaceCwd
    search.search('')
    dialog.showModal()
    void checkPython()
    void load(paths.find(Boolean) ?? '')
    if (historyPath) void inspect(historyPath)
    const request = directoryRevision
    void app.initialWorkspace().then(path => {
      if (!path || !owns()) return
      addShortcut(path)
      if (!historyPath && request === directoryRevision && !currentPath && !pathInput.value) void load(path)
    })
  }

  opener.onclick = () => open()

  shortcuts.onchange = () => {
    if (shortcuts.value) void load(shortcuts.value)
    shortcuts.selectedIndex = 0
  }
  pathForm.onsubmit = event => {
    event.preventDefault()
    void load(pathInput.value)
  }
  query.oninput = () => search.search(query.value.trim())
  dialog.onclose = () => standby.render(() => {
    if (dialog.open) return
    search.retire()
    fileOperation?.abort()
    filePath = ''
    detail.replaceChildren()
    list.replaceChildren()
    results.replaceChildren()
    pages.replaceChildren()
    if (!inserted && !opener.disabled && (document.activeElement === document.body || dialog.contains(document.activeElement))) {
      const focus = returnFocus.isConnected ? returnFocus : opener
      focus.focus()
    }
    inserted = false
  })

  function render(newThread = false) {
    opener.disabled = newThread || !app.activeId || app.connection !== 'connected'
    if (dialog.open && (newThread || !owns())) {
      fileOperation?.abort()
      search.retire()
      dialog.close()
    }
  }
  return { open, render }
}
