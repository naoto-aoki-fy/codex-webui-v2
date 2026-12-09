import type { AppState } from '../state/app.ts'
import { standby } from './standby.ts'

export function mountFavicon(app: AppState) {
  const icons = ['png', 'svg'].map(format => ({
    format,
    link: document.getElementById(`favicon-${format}`),
  }))
  const darkTheme = matchMedia('(prefers-color-scheme: dark)')
  let lit = false
  let destination = app.notificationDestinationRevision

  const render = () => {
    const theme = darkTheme.matches ? 'dark' : 'light'
    const stem = `./icons/favicon/favicon-${theme}${lit ? '-notification' : ''}`
    for (const { format, link } of icons) {
      const href = `${stem}.${format}`
      if (link && link.getAttribute('href') !== href) link.setAttribute('href', href)
    }
  }

  darkTheme.addEventListener('change', render)
  function clear() {
    if (!lit) return
    lit = false
    render()
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !standby.active) clear()
  })
  app.subscribe(change => {
    if (change.type === 'selection' && destination !== app.notificationDestinationRevision) {
      destination = app.notificationDestinationRevision
      lit = false
      render()
    } else if (change.type === 'notification' && (document.hidden || standby.active) && !lit) {
      lit = true
      render()
    }
  })
  render()
  return clear
}
