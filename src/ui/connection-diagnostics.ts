import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'

export function mountConnectionDiagnostics(app: AppState, dialog: HTMLDialogElement) {
  const details = byId<HTMLDetailsElement>('connection-diagnostics')
  const statusValue = byId('diagnostic-status')
  const schemeValue = byId('diagnostic-scheme')
  const methodValue = byId('diagnostic-method')
  const timeValue = byId('diagnostic-response-time')

  function render() {
    if (!dialog.open || !details.open) return
    const { status, socket, responseTime } = app.connectionDiagnostics
    setText(statusValue, { disconnected: 'Disconnected', connecting: 'Connecting', connected: 'Connected' }[status])
    setText(schemeValue, socket?.scheme ?? 'Unavailable')
    setText(methodValue, socket ? socket.protocol || 'JSON without subprotocol' : 'Unavailable')
    setText(timeValue, responseTime === undefined ? 'Unavailable' : `${Math.round(responseTime)} ms`)
  }

  details.addEventListener('toggle', render)
  app.subscribe(change => {
    if (change.type === 'diagnostics' || change.type === 'threads') render()
  })
  return render
}

function setText(node: HTMLElement, value: string) {
  if (node.textContent !== value) node.textContent = value
}
