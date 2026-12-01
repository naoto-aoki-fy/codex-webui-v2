import { GoalTextError, goalTextCommand, validGoalFilename, validGoalText } from '../goals/goal-texts.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { setText } from './text-block.ts'

type Send = (request: Parameters<typeof goalTextCommand>[2]) => ReturnType<typeof goalTextCommand>
const chooseText = 'Choose a saved text…'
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
  use: (text: string) => void, renderGoal: () => void,
) {
  const picker = byId<HTMLSelectElement>('choose-goal-text')
  const pickerStatus = byId('choose-goal-text-status')
  const management = byId<HTMLDetailsElement>('manage-goal-texts')
  const select = byId<HTMLSelectElement>('goal-text-name')
  const editor = byId<HTMLTextAreaElement>('goal-text-edit')
  const serverText = byId<HTMLTextAreaElement>('goal-text-server')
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
  let busy = false
  let writing = false
  let listed = false
  let loadingList = false
  let listNotice = ''
  let notice = ''
  let copied = ''
  let copyRequest: { name: string } | undefined
  let copyNotice = ''
  let selected = ''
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
      file = undefined
      session = commands
      resetChoice()
    }
    const ready = !!commands && listed && !busy
    const write = fileWrite()
    const writable = ready && !write
    const canEdit = !!file && ready
    const connection = commands ? '' : app.connection === 'connecting' ? 'Connecting…'
      : 'Open Manage saved texts to reconnect.'
    const pickerMessage = connection || (loadingList ? 'Loading saved texts…'
      : listNotice || (copyRequest ? 'Loading saved text…' : copyNotice))
    pickerStatus.hidden = !pickerMessage
    setText(pickerStatus, pickerMessage)
    picker.disabled = !commands || !listed || loadingList || objective.disabled || picker.options.length < 2
    const fileStatus = write && !write.pending
      ? `File change unconfirmed for ${write.name}. Reload saved texts to check the server before trying again.`
      : ''
    setText(byId('goal-texts-status'), (busy || write?.pending) && commands
      ? 'Working with saved texts…' : [fileStatus, notice || listNotice].filter(Boolean).join(' '))
    reload.disabled = !commands || busy || !!write?.pending
    reconnect.hidden = !!commands
    reconnect.disabled = app.connection === 'connecting'
    select.disabled = !writable
    editor.disabled = busy || (!file && !dirty())
    newName.disabled = busy
    byId('goal-text-review').hidden = !file || !dirty() || !reviewing
    create.disabled = !writable || !validGoalFilename(filename()) || !validGoalText(objective.value)
    update.disabled = !writable || !canEdit || !dirty() || !validGoalText(editor.value)
    remove.disabled = !writable || !canEdit
  }

  function cancelCopy() {
    copyRequest = undefined
    copyNotice = ''
    picker.value = copied
  }

  function resetChoice() {
    copied = ''
    cancelCopy()
  }

  function checkClose() {
    return !writing && (!dirty() || window.confirm('Discard unsaved changes to the saved text?'))
  }

  function resetEditor() {
    editor.value = baseline = ''
    serverText.value = ''
    reviewing = false
    file = undefined
  }

  function sender(commands: NonNullable<typeof session>, owner: NonNullable<typeof anchor>): Send {
    return async request => {
      const result = await goalTextCommand(commands, owner.directory, request)
      if (commands !== app.goalTextCommands || owner !== anchor || !dialog.open) throw new Error()
      return result
    }
  }

  async function run(work: (send: Send) => Promise<void>, mutationName = '') {
    const commands = app.goalTextCommands
    const owner = anchor
    if (!commands || !owner || busy || !dialog.open || (mutationName && fileWrite())) return
    const write = mutationName ? { name: mutationName, pending: true } : undefined
    if (write) fileWrites.set(owner.destination, write)
    busy = true
    writing = !!mutationName
    notice = ''
    renderGoal()
    try {
      await work(sender(commands, owner))
      if (write) fileWrites.delete(owner.destination)
      return owner === anchor && dialog.open
    } catch (error) {
      if (write) {
        if (error instanceof GoalTextError) fileWrites.delete(owner.destination)
        else write.pending = false
      }
      if (!dialog.open || owner !== anchor) return
      notice = error instanceof GoalTextError ? error.message
        : 'Could not load saved Goal texts from App Server. Reload to try again.'
    } finally {
      if (owner === anchor) busy = writing = false
      renderGoal()
    }
  }

  async function read(send: Send, name: string) {
    file = undefined
    file = await readText(send, name)
    serverText.value = file.text
    const preserve = dirty() && editor.value !== serverText.value
    reviewing = preserve && (reviewing || serverText.value !== baseline)
    baseline = serverText.value
    if (!preserve) editor.value = baseline
    if (file.text.trim() && !validGoalText(file.text)) notice = 'This text exceeds 4,000 characters. Shorten it to save it.'
  }

  function setSelection(name: string) {
    selected = name
    select.value = name
    if (select.selectedIndex === -1) select.value = ''
  }

  async function load(send: Send, preferred: string, verify = '') {
    const owner = anchor
    listed = false
    loadingList = true
    listNotice = ''
    file = undefined
    render()
    let names: string[]
    try {
      const result = await send({ action: 'list' })
      if (!Array.isArray(result.names) || !result.names.every(validGoalFilename)) throw new Error()
      names = result.names
    } catch (error) {
      if (owner === anchor && dialog.open) {
        listNotice = error instanceof GoalTextError ? error.message : 'Could not load saved texts. Reload saved texts to try again.'
      }
      throw error
    } finally {
      if (owner === anchor) loadingList = false
    }
    const pickerOptions = document.createDocumentFragment()
    const editorOptions = document.createDocumentFragment()
    pickerOptions.append(new Option(chooseText, ''))
    editorOptions.append(new Option(names.length ? 'Choose a saved text' : 'No saved texts', ''))
    for (const name of names) {
      pickerOptions.append(new Option(name, name))
      editorOptions.append(new Option(name, name))
    }
    picker.replaceChildren(pickerOptions)
    select.replaceChildren(editorOptions)
    if (!names.includes(copied)) copied = ''
    if (copyRequest && !names.includes(copyRequest.name)) cancelCopy()
    picker.value = copyRequest?.name ?? copied
    listed = true
    setSelection(names.includes(preferred) || dirty() ? preferred : '')
    render()
    if (verify && verify !== preferred && names.includes(verify)) await readText(send, verify)
    if (preferred && names.includes(preferred)) await read(send, preferred)
    if (verify) {
      notice = !names.includes(verify) ? `${verify} is absent from the server list.`
        : verify === preferred ? `Loaded the current server text for ${verify}.` : `${verify} exists on the server.`
      if (owner) fileWrites.delete(owner.destination)
    }
  }

  function open() {
    const directory = app.goalTextDirectory
    anchor = { directory, destination: JSON.stringify([app.connectionEndpoint, directory]) }
    listed = busy = writing = loadingList = false
    listNotice = notice = selected = ''
    resetEditor()
    newName.value = ''
    picker.replaceChildren(new Option(chooseText, ''))
    resetChoice()
    select.replaceChildren()
    management.open = false
    void refresh()
  }

  function refresh(checkWrite = false) {
    const verify = checkWrite ? fileWrite()?.name ?? '' : ''
    return run(send => load(send, selected || verify, verify))
  }

  picker.onchange = async () => {
    const name = picker.value
    const commands = app.goalTextCommands
    const owner = anchor
    copyNotice = ''
    const request = name ? { name } : undefined
    copyRequest = request
    if (!name) copied = ''
    render()
    if (!request || !owner || !commands) return
    const current = () => request === copyRequest && commands === app.goalTextCommands && owner === anchor && dialog.open
    try {
      const { text } = await readText(sender(commands, owner), name)
      if (!current() || objective.disabled) return
      if (!validGoalText(text)) {
        copyNotice = 'Saved text must contain 1 to 4,000 characters. Edit it in Manage saved texts.'
        return
      }
      const value = normalizeObjective(text)
      if (hasUnsavedObjective() && objective.value !== value
        && !window.confirm('Replace the unsaved Objective with this saved text?')) return
      copied = name
      use(value)
    } catch (error) {
      if (current()) copyNotice = error instanceof GoalTextError ? error.message : 'Could not load the selected saved text.'
    } finally {
      if (current()) {
        copyRequest = undefined
        picker.value = copied
        render()
      }
    }
  }
  select.onchange = () => {
    const next = select.value
    if (dirty() && !window.confirm('Discard unsaved changes to the saved text?')) {
      setSelection(selected)
      return
    }
    resetEditor()
    setSelection(next)
    if (next) void run(send => read(send, next))
    else render()
  }
  reload.onclick = () => { if (!reload.disabled) void refresh(true) }
  reconnect.onclick = () => { void app.connect() }
  editor.oninput = newName.oninput = render
  create.onclick = () => {
    if (create.disabled) return
    const name = filename()
    void run(async send => {
      await send({ action: 'create', name, text: objective.value })
      newName.value = ''
      if (!dirty()) {
        resetEditor()
        selected = name
      }
    }, name).then(saved => { if (saved) return refresh() })
  }
  update.onclick = () => {
    if (update.disabled || !file) return
    const name = selected
    const revision = file.revision
    void run(async send => {
      await send({ action: 'update', name, revision, text: editor.value })
      baseline = editor.value
    }, name).then(saved => { if (saved) return refresh() })
  }
  remove.onclick = () => {
    if (remove.disabled || !file || !window.confirm(`Delete the saved Goal text "${selected}"?`)) return
    const name = selected
    const revision = file.revision
    void run(async send => {
      await send({ action: 'delete', name, revision })
      resetEditor()
    }, name).then(saved => { if (saved) return refresh() })
  }

  return { open, render, cancelCopy, resetChoice, checkClose, get writing() { return writing } }
}
