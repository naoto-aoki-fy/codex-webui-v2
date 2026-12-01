import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { standby } from './standby.ts'

const messages = {
  completed: 'A turn completed.',
  failed: 'A turn failed.',
  interrupted: 'A turn was interrupted.',
  approval: 'An approval is required.',
  question: 'A question needs your answer.',
}

export function mountBrowserNotifications(app: AppState) {
  const button = byId<HTMLButtonElement>('toggle-browser-notifications')
  const status = byId('browser-notification-status')
  let pending: number | undefined
  let failed: number | undefined

  function render() {
    if (standby.active) return
    const enabled = app.browserNotifications
    const revision = app.notificationDestinationRevision
    button.textContent = enabled ? 'Disable browser notifications' : 'Enable browser notifications'
    button.disabled = pending === revision || (!enabled && typeof Notification !== 'function')
    status.textContent = typeof Notification !== 'function' ? 'Browser notifications are unavailable.'
      : pending === revision ? 'Waiting for browser permission…'
      : Notification.permission === 'denied' ? 'Browser permission is blocked. Check the site’s browser settings.'
      : failed === revision ? 'Browser permission was not granted.'
      : enabled && Notification.permission !== 'granted' ? 'Allow notifications in the browser to receive them.'
      : enabled ? 'Enabled' : 'Disabled'
  }

  button.onclick = async () => {
    const revision = app.notificationDestinationRevision
    failed = undefined
    if (app.browserNotifications) {
      app.setBrowserNotifications(false)
    } else if (typeof Notification === 'function' && pending !== revision) {
      pending = revision
      render()
      let granted = false
      try {
        granted = Notification.permission === 'granted' || await Notification.requestPermission() === 'granted'
      } catch {
        // The browser may disallow permission prompts in this context.
      }
      if (pending === revision) pending = undefined
      if (revision === app.notificationDestinationRevision) {
        if (granted) app.setBrowserNotifications(true)
        else failed = revision
      }
    }
    render()
  }

  app.subscribe(change => {
    if (change.type === 'selection') render()
    if (change.type !== 'notification' || (!document.hidden && !standby.active) || change.threadId !== app.activeId
      || !app.browserNotifications) return
    try {
      if (typeof Notification === 'function' && Notification.permission === 'granted') {
        new Notification('Codex WebUI', { body: messages[change.kind] })
      }
    } catch {
      // In-page events and controls remain available if delivery fails.
    }
  })
  return render
}
