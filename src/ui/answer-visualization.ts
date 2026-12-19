import { workspaceRelative } from '../codex/workspace-path.ts'
import { resolveFilePath } from '../workspace/file-reference.ts'
import { transferLimit } from '../workspace/filesystem.ts'
import type { Visualization } from './answer-notation.ts'
import { saveFileBlob, type ConversationFiles } from './conversation-file.ts'
import { decodeFileText } from './file-text.ts'
import { previewButton } from './preview-controls.ts'
import { visualizationDocument } from './visualization-document.ts'
import { copyText, element, scrollableText } from './text-block.ts'

type Source = { path: string; text: string; bytes: Uint8Array<ArrayBuffer> }

export function answerVisualization(spec: Visualization, files: ConversationFiles, lifetime: AbortSignal,
  update: (render: () => void) => void,
) {
  const node = element('section', 'answer-visualization')
  node.dataset.mode = spec.mode
  const title = element('h3')
  title.textContent = spec.title
  const location = element('p', 'visualization-path')
  const actions = element('div', 'preview-controls')
  const status = element('p', 'visualization-status')
  status.setAttribute('role', 'status')
  const warning = element('p', 'visualization-warning')
  warning.textContent = 'Run only trusted HTML. It can send data externally and may reach App Servers without Origin validation, such as private rootless Nginx deployments.'
  const run = previewButton('Run')
  run.classList.add('primary')
  const source = previewButton('Source')
  const copy = previewButton('Copy')
  const save = previewButton('Save')
  const expand = previewButton('Expand')
  const stop = previewButton('Stop')
  expand.hidden = stop.hidden = true
  const dialog = element('dialog', 'visualization-display')
  dialog.setAttribute('aria-label', spec.title)
  const header = element('div', 'preview-dialog-heading')
  header.hidden = true
  const displayTitle = element('h2')
  displayTitle.textContent = spec.title
  const modalSource = previewButton('Source')
  const modalStop = previewButton('Stop')
  const collapse = previewButton('Return to conversation')
  collapse.autofocus = true
  header.append(displayTitle, modalSource, modalStop, collapse)
  dialog.append(header)
  const pre = scrollableText('HTML source')
  const code = element('code')
  pre.append(code)
  pre.hidden = true
  source.setAttribute('aria-expanded', 'false')
  actions.append(run, source, copy, save, expand, stop)
  node.append(title, location, warning, actions, status, pre, dialog)

  let confirmed: Source | undefined
  let pending: AbortController | undefined
  let session: AbortSignal | undefined
  let running: { frame: HTMLIFrameElement; input: Source } | undefined
  let starting = false

  function displayPath(cwd: string) {
    const path = resolveFilePath(spec.path, cwd)
    const outside = path !== undefined && cwd.startsWith('/') && workspaceRelative(cwd, path, 'linux') === undefined
    location.textContent = path ? path + (outside ? ' · Outside the working directory' : '') : spec.path
    return path
  }

  function showSource(value: Source | undefined) {
    confirmed = value
    pre.hidden = value === undefined
    code.textContent = value?.text ?? ''
    source.setAttribute('aria-expanded', String(!pre.hidden))
  }

  function syncControls() {
    run.hidden = !!running
    run.disabled = starting
    expand.hidden = !running
    stop.hidden = !running && !starting
  }

  function stopExecution() {
    pending?.abort()
    pending = undefined
    starting = false
    running?.frame.remove()
    running = undefined
    if (dialog.matches(':modal')) dialog.close()
    else dialog.removeAttribute('open')
    header.hidden = true
    status.textContent = ''
    syncControls()
  }

  function reset() {
    stopExecution()
    showSource(undefined)
  }

  const resetSession = () => update(reset)
  lifetime.addEventListener('abort', reset, { once: true })

  async function withSource(message: string, apply: (value: Source, signal: AbortSignal) => void | Promise<void>,
    startExecution = false,
  ) {
    if (pending || lifetime.aborted) return
    const access = files()
    if (access.signal.aborted) return
    const path = displayPath(access.cwd)
    if (!access.filesystem || !path) {
      status.textContent = access.filesystem ? 'The server HTML path could not be resolved.' : 'Connect to the App Server to read this HTML file.'
      return
    }
    if (session !== access.signal) {
      session?.removeEventListener('abort', resetSession)
      session = access.signal
      session.addEventListener('abort', resetSession, { once: true, signal: lifetime })
    }
    const operation = pending = new AbortController()
    const signal = AbortSignal.any([lifetime, access.signal, operation.signal])
    starting = startExecution
    syncControls()
    status.textContent = message
    try {
      const snapshot = confirmed ?? running?.input
      let value = snapshot?.path === path ? snapshot : undefined
      if (!value) {
        const { bytes } = await access.filesystem.readComplete(path, transferLimit, signal)
        signal.throwIfAborted()
        const text = decodeFileText(bytes, true, true)
        if (text === undefined) throw new Error('Visualization source must be valid UTF-8 HTML.')
        value = { path, bytes, text }
      }
      status.textContent = ''
      await apply(value, signal)
    } catch (error) {
      if (!signal.aborted) status.textContent = error instanceof Error ? error.message : 'Could not read the HTML file.'
    } finally {
      if (pending === operation) {
        pending = undefined
        starting = false
        syncControls()
      }
    }
  }

  run.onclick = () => void withSource('Loading HTML to run…', input => update(() => {
    const moveFocus = document.activeElement === run || document.activeElement === document.body
    const frame = element('iframe')
    frame.title = spec.title
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.referrerPolicy = 'no-referrer'
    frame.srcdoc = visualizationDocument(input.text)
    showSource(undefined)
    running = { frame, input }
    dialog.append(frame)
    dialog.setAttribute('open', '')
    syncControls()
    if (moveFocus) expand.focus({ preventScroll: true })
  }), true)

  source.onclick = modalSource.onclick = () => {
    if (running) {
      const input = running.input
      update(() => {
        stopExecution()
        showSource(input)
        source.focus({ preventScroll: true })
      })
    } else if (confirmed) update(() => showSource(undefined))
    else {
      if (starting) stopExecution()
      void withSource('Loading HTML source…', value => update(() => showSource(value)))
    }
  }
  stop.onclick = modalStop.onclick = () => update(() => {
    stopExecution()
    run.focus({ preventScroll: true })
  })
  expand.onclick = () => {
    if (!running || dialog.matches(':modal')) return
    header.hidden = false
    // Promote the same connected dialog and frame to the top layer.
    dialog.removeAttribute('open')
    dialog.showModal()
  }
  collapse.onclick = () => {
    if (!dialog.matches(':modal')) return
    dialog.close()
    header.hidden = true
    if (running) {
      dialog.setAttribute('open', '')
      expand.focus({ preventScroll: true })
    }
  }
  dialog.addEventListener('cancel', event => {
    event.preventDefault()
    collapse.click()
  }, { signal: lifetime })
  copy.onclick = () => void withSource('Loading HTML to copy…', async (value, signal) => {
    const copied = await copyText(value.text)
    if (!signal.aborted) status.textContent = copied ? 'Copied' : 'Could not copy. Open Source to select the text.'
  })
  save.onclick = () => void withSource('Loading HTML to save…', value => {
    saveFileBlob(new Blob([value.bytes], { type: 'text/html;charset=utf-8' }), value.path.split('/').at(-1)!)
    status.textContent = 'Saved'
  })
  displayPath(files().cwd)
  return { node, reset }
}
