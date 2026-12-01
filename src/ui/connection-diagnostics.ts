import type { AppState } from '../state/app.ts'
import type { diagnosticLogFile } from '../diagnostics/log-file.ts'
import { byId } from './elements.ts'
import { standby } from './standby.ts'
import type { ModelPickerLog } from './model-picker-log.ts'
import { setText, writeClipboard } from './text-block.ts'

type Diagnostics = AppState['connectionDiagnostics']
const unavailable = 'Unavailable'

function diagnosticsRows({ status, socket, responseTime, appServerVersion, runtime }: Diagnostics) {
  return {
    status: ['Connection status', { disconnected: 'Disconnected', connecting: 'Connecting', connected: 'Connected' }[status]],
    scheme: ['WebSocket scheme', socket?.scheme ?? unavailable],
    method: ['Communication method', socket ? socket.protocol || 'JSON without subprotocol' : unavailable],
    'response-time': ['Latest RPC response time', responseTime === undefined ? unavailable : `${Math.round(responseTime)} ms`],
    'app-server': ['App Server version', appServerVersion],
    python: ['Python version', runtime?.python],
    sqlite: ['SQLite version used by Python', runtime?.sqlite === null ? unavailable : runtime?.sqlite],
    zstd: ['Server zstd CLI for history', runtime?.zstd === undefined ? undefined : runtime.zstd ? 'Available' : unavailable],
  } as const
}

export function diagnosticsText(data: Diagnostics) {
  return Object.values(diagnosticsRows(data)).flatMap(([label, value]) => value === undefined ? [] : [`${label}: ${value}`]).join('\n')
}

export function mountConnectionDiagnostics(app: AppState, dialog: HTMLDialogElement, modelLog: ModelPickerLog) {
  const details = byId<HTMLDetailsElement>('connection-diagnostics')
  const copy = byId<HTMLButtonElement>('copy-connection-diagnostics')
  const manual = byId<HTMLTextAreaElement>('diagnostic-copy-text')
  const copyStatus = byId('diagnostic-copy-status')
  const check = byId<HTMLButtonElement>('check-runtime-environment')
  const runtimeStatus = byId('diagnostic-runtime-status')
  const rows = Object.keys(diagnosticsRows(app.connectionDiagnostics))
    .map(key => [key as keyof ReturnType<typeof diagnosticsRows>, byId(`diagnostic-${key}`)] as const)
  let owner = app.connectionDetails
  let copyRevision = 0

  const startModelLog = byId<HTMLButtonElement>('start-model-logging')
  const downloadModelLog = byId<HTMLButtonElement>('download-model-log')
  const modelLogStatus = byId('model-log-status')

  startModelLog.onclick = () => {
    modelLog.start()
    startModelLog.disabled = true
    downloadModelLog.disabled = false
    modelLogStatus.hidden = false
    setText(modelLogStatus, 'Recording. Close settings and tap the model picker in the message input.')
  }

  downloadModelLog.onclick = () => {
    const log = modelLog.stop()
    if (!log) return
    downloadLog(log)
    startModelLog.disabled = false
    setText(modelLogStatus, 'Recording stopped. You can download this log again.')
  }

  const startResponseLog = byId<HTMLButtonElement>('start-response-logging')
  const downloadResponseLog = byId<HTMLButtonElement>('download-response-log')
  const responseLogStatus = byId('response-log-status')

  startResponseLog.onclick = () => {
    app.responseLog.start()
    startResponseLog.disabled = true
    downloadResponseLog.disabled = false
    responseLogStatus.hidden = false
    setText(responseLogStatus, 'Recording. If a response disappears, save from this screen before reloading.')
  }

  downloadResponseLog.onclick = () => {
    const log = app.responseLog.stop()
    if (!log) return
    downloadLog(log)
    startResponseLog.disabled = false
    setText(responseLogStatus, 'Recording stopped. You can download this log again.')
  }

  function downloadLog(log: ReturnType<typeof diagnosticLogFile>) {
    const url = URL.createObjectURL(new Blob([log.json], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = log.name
    link.hidden = true
    details.append(link)
    link.click()
    link.remove()
    // Keep the URL alive until the browser has started the download.
    setTimeout(() => URL.revokeObjectURL(url), 1500)
  }

  function resetCopy() {
    copyRevision++
    copyStatus.hidden = true
    copyStatus.textContent = ''
    manual.hidden = true
    manual.value = ''
  }

  function render() {
    if (standby.active) return
    if (owner !== app.connectionDetails) {
      owner = app.connectionDetails
      resetCopy()
    }
    if (!dialog.open || !details.open) return
    const fs = app.workspaceFilesystem
    const values = diagnosticsRows(app.connectionDiagnostics)
    for (const [key, node] of rows) {
      const fallback = key !== 'app-server' && fs && !fs.capabilities ? 'Not checked' : unavailable
      setText(node, values[key][1] ?? fallback)
    }
    check.hidden = !!fs?.capabilities?.runtime
    check.disabled = !fs || fs.checking
    const checking = fs?.checking === true
    const failed = !!fs?.capabilities && !fs.capabilities.runtime
    runtimeStatus.hidden = !checking && !failed
    setText(runtimeStatus, checking ? 'Checking runtime environment…' : failed ? 'Could not check the runtime environment.' : '')
  }

  check.onclick = () => {
    const fs = app.workspaceFilesystem
    if (!fs || fs.checking || fs.capabilities?.runtime) return
    void fs.check(!!fs.capabilities)
    render()
  }

  copy.onclick = async () => {
    resetCopy()
    const revision = copyRevision
    const connection = app.connectionDetails
    const text = diagnosticsText(app.connectionDiagnostics)
    const copied = await writeClipboard(text)
    if (revision !== copyRevision || connection !== app.connectionDetails || !dialog.open || !details.open) return
    copyStatus.hidden = false
    copyStatus.textContent = copied ? 'Diagnostics copied.' : 'Clipboard unavailable. Copy the selected text manually.'
    if (!copied) {
      manual.hidden = false
      manual.value = text
      manual.focus()
      manual.select()
    }
  }

  details.addEventListener('toggle', () => {
    if (!details.open) standby.render(resetCopy)
    render()
  })
  dialog.addEventListener('close', () => { if (!dialog.open) standby.render(resetCopy) })
  app.subscribe(change => {
    if (change.type === 'diagnostics' || change.type === 'threads' || change.type === 'controls') render()
  })
  return render
}
