import { GoalTextError, goalTextCommand, validGoalFilename, validGoalText } from '../goals/goal-texts.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { setText } from './text-block.ts'

export function mountGoalTexts(
  app: AppState, objective: HTMLTextAreaElement, canUse: () => boolean, hasUnsavedObjective: () => boolean,
  use: (text: string) => void,
) {
  const dialog = byId<HTMLDialogElement>('goal-texts-dialog')
  const select = byId<HTMLSelectElement>('goal-text-name')
  const editor = byId<HTMLTextAreaElement>('goal-text-edit')
  const serverText = byId<HTMLTextAreaElement>('goal-text-server')
  const newName = byId<HTMLInputElement>('new-goal-text-name')
  const reload = byId<HTMLButtonElement>('reload-goal-texts')
  const reconnect = byId<HTMLButtonElement>('reconnect-goal-texts')
  const useText = byId<HTMLButtonElement>('use-goal-text')
  const create = byId<HTMLButtonElement>('create-goal-text')
  const update = byId<HTMLButtonElement>('update-goal-text')
  const remove = byId<HTMLButtonElement>('delete-goal-text')
  const close = byId<HTMLButtonElement>('close-goal-texts')
  let anchor: { directory: string } | undefined
  let session: AppState['goalTextCommands']
  let busy = false
  let listed = false
  let notice = ''
  let verify = ''
  let selected = ''
  let baseline = ''
  let reviewing = false
  let file: { text: string; revision: string } | undefined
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
    }
    const ready = !!commands && listed && !busy
    const writable = ready && !verify
    const canEdit = !!file && ready
    const status = busy && commands ? 'Working with saved texts…' : notice
    const connection = commands ? '' : app.connection === 'connecting' ? 'Connecting…'
      : 'Reconnect to reload saved texts.'
    setText(byId('goal-texts-status'), [status, connection].filter(Boolean).join(' '))
    reload.disabled = !commands || busy
    reconnect.hidden = !!commands
    reconnect.disabled = app.connection === 'connecting'
    select.disabled = !writable
    editor.disabled = busy || (!file && !dirty())
    newName.disabled = busy
    byId('goal-text-review').hidden = !file || !dirty() || !reviewing
    useText.disabled = !canEdit || !canUse() || !validGoalText(file?.text ?? '')
    create.disabled = !writable || !validGoalFilename(filename()) || !validGoalText(objective.value)
    update.disabled = !writable || !canEdit || !dirty() || !validGoalText(editor.value)
    remove.disabled = !writable || !canEdit
    close.disabled = busy
  }

  function checkClose() {
    return !busy && (!dirty() || window.confirm('Discard unsaved changes to the saved text?'))
  }

  function resetEditor() {
    editor.value = baseline = ''
    serverText.value = ''
    reviewing = false
    file = undefined
  }

  async function run(name: string, mutation: boolean, work: (send: Send) => Promise<void>) {
    const commands = app.goalTextCommands
    const owner = anchor
    if (!commands || !owner || busy || !dialog.open) return
    const retired = () => commands !== app.goalTextCommands || owner !== anchor || !dialog.open
    busy = true
    notice = ''
    render()
    try {
      await work(async request => {
        const result = await goalTextCommand(commands, owner.directory, request)
        if (retired()) throw new Error()
        return result
      })
      return true
    } catch (error) {
      if (!dialog.open || owner !== anchor) return
      if (mutation && !(error instanceof GoalTextError)) verify = name
      notice = verify ? `File change unconfirmed for ${verify}. Reload saved texts to check the server before trying again.`
        : error instanceof GoalTextError ? error.message
          : 'Could not load saved Goal texts from App Server. Reload to try again.'
    } finally {
      if (owner === anchor) {
        busy = false
        render()
      }
    }
  }

  type Send = (request: Parameters<typeof goalTextCommand>[2]) => ReturnType<typeof goalTextCommand>

  async function read(send: Send, name: string) {
    file = undefined
    const result = await send({ action: 'read', name })
    if (typeof result.text !== 'string' || typeof result.revision !== 'string'
      || !/^[0-9a-f]{64}$/.test(result.revision)) throw new Error()
    file = { text: result.text, revision: result.revision }
    serverText.value = file.text
    const preserve = dirty() && editor.value !== serverText.value
    reviewing = preserve && (reviewing || serverText.value !== baseline)
    baseline = serverText.value
    if (!preserve) editor.value = baseline
    if (file.text.trim() && !validGoalText(file.text)) notice = 'This text exceeds 4,000 characters. Shorten it to save or use it.'
  }

  function setSelection(name: string) {
    selected = name
    if ([...select.options].some(option => option.value === name)) select.value = name
    else select.value = ''
  }

  async function load(send: Send, preferred: string) {
    listed = false
    file = undefined
    const result = await send({ action: 'list' })
    if (!Array.isArray(result.names) || !result.names.every(validGoalFilename)) throw new Error()
    const names = result.names
    const options = document.createDocumentFragment()
    options.append(new Option(names.length ? 'Choose a saved text' : 'No saved texts', ''))
    for (const name of names) options.append(new Option(name, name))
    select.replaceChildren(options)
    listed = true
    setSelection(names.includes(preferred) || dirty() ? preferred : '')
    if (preferred && names.includes(preferred)) await read(send, preferred)
    if (verify) {
      notice = names.includes(verify) ? `Loaded the current server text for ${verify}.` : `${verify} is absent from the server list.`
      verify = ''
    }
  }

  function open() {
    anchor = { directory: app.goalTextDirectory }
    listed = busy = false
    notice = verify = selected = ''
    resetEditor()
    newName.value = ''
    select.replaceChildren()
    dialog.showModal()
    void refresh()
  }

  function refresh() { return run('', false, send => load(send, verify || selected)) }

  select.onchange = () => {
    const next = select.value
    if (dirty() && !window.confirm('Discard unsaved changes to the saved text?')) {
      setSelection(selected)
      return
    }
    resetEditor()
    setSelection(next)
    if (next) void run('', false, send => read(send, next))
    else render()
  }
  reload.onclick = () => { void refresh() }
  reconnect.onclick = () => { void app.connect() }
  editor.oninput = newName.oninput = render
  useText.onclick = () => {
    if (useText.disabled || !file || !checkClose()) return
    if (hasUnsavedObjective() && objective.value !== file.text
      && !window.confirm('Replace the unsaved Objective with this saved text?')) return
    use(file.text)
    dialog.close()
  }
  create.onclick = () => {
    if (create.disabled) return
    const name = filename()
    if (dirty()) {
      if (!window.confirm('Discard unsaved changes to the saved text?')) return
      resetEditor()
      setSelection('')
    }
    void run(name, true, async send => {
      await send({ action: 'create', name, text: objective.value })
      newName.value = ''
      resetEditor()
      // The write was acknowledged. A subsequent refresh is a separate operation.
    }).then(saved => { if (saved) return run('', false, send => load(send, name)) })
  }
  update.onclick = () => {
    if (update.disabled || !file) return
    const name = selected
    const revision = file.revision
    void run(name, true, async send => {
      await send({ action: 'update', name, revision, text: editor.value })
      baseline = editor.value
    }).then(saved => { if (saved) return refresh() })
  }
  remove.onclick = () => {
    if (remove.disabled || !file || !window.confirm(`Delete the saved Goal text "${selected}"?`)) return
    const name = selected
    const revision = file.revision
    void run(name, true, async send => {
      await send({ action: 'delete', name, revision })
      resetEditor()
    }).then(saved => { if (saved) return refresh() })
  }
  close.onclick = () => { if (checkClose()) dialog.close() }
  dialog.oncancel = event => { if (!checkClose()) event.preventDefault() }

  return { open, render, get opened() { return dialog.open }, close: () => dialog.close() }
}
