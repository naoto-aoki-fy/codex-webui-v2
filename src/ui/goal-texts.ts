import { GoalTextError, goalTextCommand, validGoalFilename, validGoalText } from '../goals/goal-texts.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { setText } from './text-block.ts'

type Send = (request: Parameters<typeof goalTextCommand>[2]) => ReturnType<typeof goalTextCommand>
const chooseText = 'Choose a saved text…'
const discard = 'Discard unsaved changes to the saved text?'
export const normalizeObjective = (text: string) => text.replace(/\r\n?/g, '\n')

async function readText(send: Send, name: string) {
  const { text, revision } = await send({ action: 'read', name })
  if (typeof text !== 'string' || typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)) {
    throw new Error('Invalid saved text response.')
  }
  return { text, revision }
}

export function mountGoalTexts(
  app: AppState, dialog: HTMLDialogElement, objective: HTMLTextAreaElement, hasUnsavedObjective: () => boolean,
  applyText: (text: string) => void, renderGoal: () => void,
) {
  const pickerSection = byId('goal-text-picker')
  const newSection = byId('goal-text-new')
  const picker = byId<HTMLSelectElement>('choose-goal-text')
  const pickerStatus = byId('choose-goal-text-status')
  const use = byId<HTMLButtonElement>('use-goal-text')
  const edit = byId<HTMLButtonElement>('edit-goal-text')
  const editorSection = byId('goal-text-editor')
  const editorLabel = byId('goal-text-edit-label')
  const editor = byId<HTMLTextAreaElement>('goal-text-edit')
  const serverText = byId<HTMLTextAreaElement>('goal-text-server')
  const showCreate = byId<HTMLButtonElement>('show-create-goal-text')
  const createSection = byId('goal-text-create')
  const newName = byId<HTMLInputElement>('new-goal-text-name')
  const reload = byId<HTMLButtonElement>('reload-goal-texts')
  const reconnect = byId<HTMLButtonElement>('reconnect-goal-texts')
  const create = byId<HTMLButtonElement>('create-goal-text')
  const update = byId<HTMLButtonElement>('update-goal-text')
  const remove = byId<HTMLButtonElement>('delete-goal-text')

  const fileWrites = new Map<string, { name: string; pending: boolean }>()
  let anchor: { directory: string; destination: string } | undefined
  const fileWrite = () => anchor && fileWrites.get(anchor.destination)
  let session: AppState['goalTextCommands']
  let writing = false
  let loadingList = false
  let listed = false
  let names: string[] = []
  let selected = ''
  let notice = ''
  let copyRequest: object | undefined
  let editorRequest: object | undefined
  let editing = false
  let creating = false
  let editorReady = false
  let baseline = ''
  let reviewing = false
  let file: Awaited<ReturnType<typeof readText>> | undefined
  const dirty = () => editor.value !== baseline
  const filename = () => {
    const name = newName.value.trim()
    return !name || name.endsWith('.md') ? name : name + '.md'
  }

  function render() {
    if (!dialog.open) return
    const commands = app.goalTextCommands
    if (session !== commands) {
      listed = false
      file = copyRequest = editorRequest = undefined
      session = commands
    }
    const write = fileWrite()
    const busy = writing || loadingList
    const ready = !!commands && listed && !busy
    const writable = ready && !write
    const available = ready && names.includes(selected)
    const canEdit = writable && !!file && !editorRequest
    const connection = commands ? '' : app.connection === 'connecting' ? 'Connecting…' : 'Disconnected. Reconnect to access saved texts.'
    const unconfirmed = write && !write.pending
      ? `File change unconfirmed for ${write.name}. Reload saved texts to check the server before trying again.`
      : ''
    const message = loadingList && commands ? 'Loading saved texts…'
      : writing && commands ? 'Saving file change…'
        : [connection, unconfirmed || (copyRequest ? 'Loading saved text…' : notice || (editorRequest ? 'Loading saved text…' : ''))]
          .filter(Boolean).join(' ')
    pickerStatus.hidden = !message
    setText(pickerStatus, message)
    picker.disabled = !ready || (!names.length && !selected)
    use.disabled = !available || !!write || !!copyRequest || dirty() || objective.disabled
    edit.disabled = !available || !!editorRequest || (editing && editorReady)
    edit.setAttribute('aria-expanded', String(editing))
    editorSection.hidden = !editing
    setText(editorLabel, editing ? `Editing ${selected}` : 'File body')
    editor.readOnly = writing || !editorReady
    byId('goal-text-review').hidden = !file || !dirty() || !reviewing
    update.disabled = !canEdit || !dirty() || !validGoalText(editor.value)
    remove.disabled = !canEdit
    reload.disabled = !commands || busy || !!write?.pending
    reconnect.hidden = !!commands
    reconnect.disabled = app.connection === 'connecting'
    showCreate.disabled = !writable || creating
    showCreate.setAttribute('aria-expanded', String(creating))
    createSection.hidden = !creating
    newName.readOnly = writing
    create.disabled = !writable || !validGoalFilename(filename()) || !validGoalText(objective.value)
  }

  function cancelCopy() { copyRequest = undefined }

  function checkClose() {
    return !writing && (!dirty() || window.confirm(discard))
  }

  function setClosing(pending: boolean) {
    pickerSection.inert = newSection.inert = pending
  }

  function resetEditor() {
    editing = editorReady = reviewing = false
    editor.value = baseline = serverText.value = ''
    file = editorRequest = undefined
  }

  function renderOptions() {
    const options = document.createDocumentFragment()
    options.append(new Option(chooseText, ''))
    for (const name of names) options.append(new Option(name, name))
    if (selected && !names.includes(selected)) options.append(new Option(`${selected} (not listed)`, selected))
    picker.replaceChildren(options)
    picker.value = selected
  }

  function requester() {
    const commands = app.goalTextCommands
    const owner = anchor
    if (!commands || !owner || !dialog.open) return
    const current = () => commands === app.goalTextCommands && owner === anchor && dialog.open
    const send: Send = async request => {
      const result = await goalTextCommand(commands, owner.directory, request)
      if (!current()) throw new Error('Stale saved text response.')
      return result
    }
    return { owner, current, send }
  }

  function applyFile(snapshot: Awaited<ReturnType<typeof readText>>) {
    file = snapshot
    serverText.value = snapshot.text
    const preserve = dirty() && editor.value !== serverText.value
    reviewing = preserve && (reviewing || serverText.value !== baseline)
    baseline = serverText.value
    if (!preserve) editor.value = baseline
    editorReady = true
  }

  function report(error: unknown, fallback: string) {
    notice = error instanceof GoalTextError ? error.message : fallback
  }

  async function readEditor(keepNotice = false) {
    const request = requester()
    if (!request) return
    const name = selected
    const token = editorRequest = {}
    const current = () => request.current() && editorRequest === token
    render()
    try {
      const snapshot = await readText(request.send, name)
      if (!current()) return
      applyFile(snapshot)
      if (!keepNotice && snapshot.text.trim() && !validGoalText(snapshot.text)) {
        notice = 'This text exceeds 4,000 characters. Shorten it to save it.'
      }
    } catch (error) {
      if (current()) {
        const previous = keepNotice ? notice : ''
        report(error, 'Could not load the selected saved text. Reload saved texts to try again.')
        if (previous) notice = `${previous} ${notice}`
      }
    } finally {
      if (current()) {
        editorRequest = undefined
        render()
      }
    }
  }

  async function refresh(checkWrite = false) {
    const request = requester()
    if (!request || loadingList || writing) return
    const verify = checkWrite ? fileWrite()?.name : undefined
    loadingList = true
    listed = false
    file = copyRequest = editorRequest = undefined
    notice = ''
    render()
    try {
      const result = await request.send({ action: 'list' })
      if (!Array.isArray(result.names) || !result.names.every(validGoalFilename)) throw new Error('Invalid saved text list.')
      if (!request.current()) return
      names = result.names
      listed = true
      if (!names.includes(selected) && !dirty()) {
        resetEditor()
        selected = verify && names.includes(verify) ? verify : ''
      }
      renderOptions()
      const verified = verify && names.includes(verify) ? await readText(request.send, verify) : undefined
      if (!request.current()) return
      if (editing && names.includes(selected)) {
        const snapshot = verify === selected && verified ? verified : await readText(request.send, selected)
        if (!request.current()) return
        applyFile(snapshot)
      }
      if (verify) {
        notice = verified ? `Loaded the current server text for ${verify}.` : `${verify} is absent from the server list.`
        fileWrites.delete(request.owner.destination)
      }
    } catch (error) {
      if (request.current()) report(error, 'Could not reload saved texts from App Server. Reload saved texts to try again.')
    } finally {
      if (request.owner === anchor) {
        loadingList = false
        render()
      }
    }
  }

  async function writeFile(name: string, sendWrite: (send: Send) => Promise<unknown>, saved: () => void) {
    const request = requester()
    if (!request || writing || loadingList || fileWrite()) return false
    const write = { name, pending: true }
    fileWrites.set(request.owner.destination, write)
    cancelCopy()
    writing = true
    notice = ''
    renderGoal()
    try {
      await sendWrite(request.send)
      fileWrites.delete(request.owner.destination)
      if (!request.current()) return false
      saved()
      return true
    } catch (error) {
      if (error instanceof GoalTextError) fileWrites.delete(request.owner.destination)
      else write.pending = false
      if (request.current()) report(error, 'Could not confirm the file change.')
      return false
    } finally {
      if (request.owner === anchor) writing = false
      renderGoal()
    }
  }

  function open() {
    const directory = app.goalTextDirectory
    anchor = { directory, destination: JSON.stringify([app.connectionEndpoint, directory]) }
    listed = writing = loadingList = creating = false
    names = []
    notice = selected = newName.value = ''
    cancelCopy()
    resetEditor()
    setClosing(false)
    renderOptions()
    void refresh()
  }

  picker.onchange = () => {
    const next = picker.value
    if (next === selected) return
    if (dirty() && !window.confirm(discard)) {
      picker.value = selected
      return
    }
    cancelCopy()
    resetEditor()
    selected = next
    notice = ''
    render()
  }

  use.onclick = async () => {
    const request = requester()
    if (use.disabled || !request) return
    const name = selected
    const token = copyRequest = {}
    const current = () => request.current() && copyRequest === token
    notice = ''
    render()
    try {
      const { text } = await readText(request.send, name)
      if (!current() || objective.disabled || dirty()) return
      if (!validGoalText(text)) {
        notice = 'Saved text must contain 1 to 4,000 characters. Use Edit file to revise it.'
        return
      }
      const value = normalizeObjective(text)
      if (hasUnsavedObjective() && objective.value !== value
        && !window.confirm('Replace the unsaved Objective with this saved text?')) return
      applyText(value)
    } catch (error) {
      if (current()) report(error, 'Could not load the selected saved text.')
    } finally {
      if (current()) {
        cancelCopy()
        render()
      }
    }
  }

  edit.onclick = () => {
    if (edit.disabled) return
    editing = true
    notice = ''
    void readEditor()
    editor.focus()
  }
  reload.onclick = () => { if (!reload.disabled) void refresh(true) }
  reconnect.onclick = () => { void app.connect() }
  editor.oninput = () => {
    if (dirty()) cancelCopy()
    render()
  }
  newName.oninput = render
  showCreate.onclick = () => {
    creating = true
    render()
    newName.focus()
  }
  newName.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    create.click()
  }
  create.onclick = async () => {
    if (create.disabled) return
    const name = filename()
    const text = objective.value
    const saved = await writeFile(name, send => send({ action: 'create', name, text }), () => {
      newName.value = ''
      creating = false
      names = [...new Set([...names, name])].sort()
      if (!dirty()) {
        cancelCopy()
        resetEditor()
        selected = name
      }
      renderOptions()
      notice = `Created ${name}.`
    })
    if (saved && dialog.open && document.activeElement === document.body) showCreate.focus()
  }
  update.onclick = async () => {
    if (update.disabled || !file) return
    const name = selected
    const revision = file.revision
    const text = editor.value
    const saved = await writeFile(name, send => send({ action: 'update', name, revision, text }), () => {
      file = undefined
      baseline = text
      reviewing = false
      notice = `Saved ${name}.`
    })
    if (!saved) return
    if (document.activeElement === document.body) editor.focus()
    // The write receipt has no revision. Refresh the editor's revision without blocking Use text.
    void readEditor(true)
  }
  remove.onclick = () => {
    if (remove.disabled || !file || !window.confirm(`Delete the saved Goal text "${selected}"?`)) return
    const name = selected
    const revision = file.revision
    void writeFile(name, send => send({ action: 'delete', name, revision }), () => {
      names = names.filter(entry => entry !== name)
      resetEditor()
      selected = ''
      renderOptions()
      notice = `Deleted ${name}.`
    })
  }

  return { open, render, cancelCopy, checkClose, setClosing, get writing() { return writing } }
}
