import type { AppState } from '../state/app.ts'

export function mountFavicon(app: AppState) {
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (!icon) return
  const darkTheme = matchMedia('(prefers-color-scheme: dark)')
  let lit = false
  let destination = app.notificationDestinationRevision

  const render = () => {
    const theme = darkTheme.matches ? 'dark' : 'light'
    const href = `./favicon-${theme}${lit ? '-notification' : ''}.svg`
    if (icon.getAttribute('href') !== href) icon.setAttribute('href', href)
  }

  darkTheme.addEventListener('change', render)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !lit) return
    lit = false
    render()
  })
  app.subscribe(change => {
    if (change.type === 'selection' && destination !== app.notificationDestinationRevision) {
      destination = app.notificationDestinationRevision
      lit = false
      render()
    } else if (change.type === 'notification' && document.hidden && !lit) {
      lit = true
      render()
    }
  })
  render()
}
