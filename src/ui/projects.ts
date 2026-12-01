import { standby } from './standby.ts'
import type { AppState } from '../state/app.ts'
import type { Project } from '../protocol/generated/v2/Project.ts'
import { isRecord } from '../rpc/client.ts'
import { byId } from './elements.ts'
import { element } from './text-block.ts'
import { mountWorkspace } from './workspace.ts'

export function projectOptions(app: AppState, blank: string, value: string) {
  const projects = [...app.projects.records.values()]
  const names = new Map<string, number>()
  for (const { name } of projects) names.set(name, (names.get(name) ?? 0) + 1)
  const options = [new Option(blank, ''), ...projects.map(project => new Option(
    names.get(project.name) === 1 ? project.name : `${project.name} (${project.id})`, project.id,
  ))]
  if (value && !app.projects.records.has(value)) {
    options.push(new Option('Unavailable project', value))
  }
  return options
}

export function workspaceStarts(app: AppState, projectId?: string) {
  const selected = projectId ? app.projects.records.get(projectId)?.roots.map(root => root.path) ?? [] : []
  return [...selected, app.lastWorkspace, ...[...app.projects.records.values()].flatMap(project =>
    project.roots.map(root => root.path))]
}

export function mountProjectDialog(app: AppState) {
  const dialog = byId<HTMLDialogElement>('project-dialog')
  const form = byId<HTMLFormElement>('project-form')
  const heading = byId('project-dialog-title')
  const fields = byId('project-edit-fields')
  const name = byId<HTMLInputElement>('project-name')
  const root = byId<HTMLInputElement>('project-root')
  const roots = byId('project-roots')
  const metadata = byId<HTMLTextAreaElement>('project-metadata')
  const save = byId<HTMLButtonElement>('save-project')
  const create = byId<HTMLButtonElement>('new-project')
  const close = byId<HTMLButtonElement>('close-project-dialog')
  const add = byId<HTMLButtonElement>('add-project-root')
  const error = byId('project-dialog-error')
  const workspace = mountWorkspace(app, byId('project-workspace'), root)
  let mode: 'create' | 'edit' | 'delete' = 'create'
  let original: Project | undefined
  let editedRoots: Project['roots'] = []
  let owner = app.projects
  let trigger: HTMLElement | undefined
  let invocation = 0
  let saving = false

  function report(message: string) {
    error.textContent = message
    error.hidden = !message
  }

  function renderRoots() {
    roots.replaceChildren(...editedRoots.map(({ path }, index) => {
      const row = element('div', 'workspace-root')
      const label = element('span')
      label.textContent = path
      const remove = element('button')
      remove.type = 'button'
      remove.textContent = 'Remove'
      remove.setAttribute('aria-label', `Remove root ${path}`)
      remove.onclick = () => {
        editedRoots.splice(index, 1)
        renderRoots()
        root.focus()
      }
      row.append(label, remove)
      return row
    }))
  }

  function open(next: typeof mode, source: HTMLElement, project?: Project) {
    if (app.connection !== 'connected' || app.projects.status !== 'ready' || app.projects.pending || app.projects.stale) return
    invocation++
    owner = app.projects
    trigger = source
    original = project
    mode = next
    saving = false
    name.value = project?.name ?? ''
    editedRoots = [...project?.roots ?? []]
    root.value = ''
    metadata.value = JSON.stringify(project?.metadata ?? {}, null, 2)
    fields.hidden = mode === 'delete'
    byId('project-delete-notice').hidden = mode !== 'delete'
    heading.textContent = mode === 'create' ? 'New project'
      : mode === 'edit' ? 'Edit project' : `Delete ${project?.name}`
    save.textContent = mode === 'delete' ? 'Delete project' : mode === 'create' ? 'Create project' : 'Save project'
    workspace.reset(workspaceStarts(app, project?.id), mode === 'create')
    renderRoots()
    report('')
    refresh()
    dialog.showModal()
    heading.focus()
  }

  create.onclick = () => open('create', create)
  close.onclick = () => dialog.close()
  dialog.onclose = () => standby.render(() => {
    if (dialog.open) return
    invocation++
    workspace.reset([])
    const key = trigger?.dataset.projectControl
    const destination = trigger?.isConnected ? trigger
      : [...document.querySelectorAll<HTMLButtonElement>('[data-project-control]')]
        .find(node => node.dataset.projectControl === key)
    if (destination && !destination.hidden) destination.focus({ preventScroll: true })
    else byId('threads-heading').focus({ preventScroll: true })
  })
  add.onclick = () => {
    if (!root.value) {
      root.focus()
      return
    }
    editedRoots.push({ path: root.value })
    root.value = ''
    workspace.reset(workspaceStarts(app, original?.id))
    renderRoots()
    root.focus()
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (save.disabled || saving || app.projects !== owner) return
    const current = invocation
    let action: Parameters<AppState['manageProject']>[0]
    if (mode === 'delete' && original) {
      action = { type: 'delete', projectId: original.id }
    } else {
      let parsed: Project['metadata']
      try {
        const value: unknown = JSON.parse(metadata.value)
        if (!isRecord(value) || Object.values(value).some(entry => typeof entry !== 'string')) throw new Error()
        parsed = value as Project['metadata']
      } catch {
        report('Enter project metadata as a JSON object with string values.')
        metadata.closest('details')!.open = true
        metadata.focus()
        return
      }
      const paths = root.value ? [...editedRoots, { path: root.value }] : editedRoots
      if (original) {
        action = {
          type: 'edit', expected: original,
          name: name.value !== original.name ? name.value : undefined,
          roots: JSON.stringify(paths) !== JSON.stringify(original.roots) ? paths : undefined,
          metadata: JSON.stringify(parsed) !== JSON.stringify(original.metadata) ? parsed : undefined,
        }
        if (action.name === undefined && action.roots === undefined && action.metadata === undefined) {
          dialog.close()
          return
        }
      } else {
        action = { type: 'create', name: name.value, roots: paths, metadata: parsed }
      }
    }
    saving = true
    report('')
    refresh()
    const message = await app.manageProject(action)
    if (!dialog.open || owner !== app.projects || current !== invocation) return
    saving = false
    if (!message) dialog.close()
    else {
      refresh()
      report(message)
    }
  }

  function refresh() {
    const available = app.connection === 'connected' && app.projects.status === 'ready' && !app.projects.stale
    create.hidden = !app.projects.records.size && !available
    create.disabled = !available || app.projects.pending
    if (owner !== app.projects && dialog.open) dialog.close()
    save.disabled = !available || app.projects.pending || saving
      || !!(original && !app.projects.records.has(original.id))
  }

  return { open, refresh }
}
