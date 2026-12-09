import darkPng from '../../icons/favicon-dark.png'
import darkSvg from '../../icons/favicon-dark.svg'
import darkNotificationPng from '../../icons/favicon-dark-notification.png'
import darkNotificationSvg from '../../icons/favicon-dark-notification.svg'
import lightPng from '../../icons/favicon-light.png'
import lightSvg from '../../icons/favicon-light.svg'
import lightNotificationPng from '../../icons/favicon-light-notification.png'
import lightNotificationSvg from '../../icons/favicon-light-notification.svg'
import type { AppState } from '../state/app.ts'
import { standby } from './standby.ts'

const favicons = {
  dark: { normal: { png: darkPng, svg: darkSvg }, lit: { png: darkNotificationPng, svg: darkNotificationSvg } },
  light: { normal: { png: lightPng, svg: lightSvg }, lit: { png: lightNotificationPng, svg: lightNotificationSvg } },
}

export function mountFavicon(app: AppState) {
  const icons = (['png', 'svg'] as const).map(format => ({
    format,
    link: document.querySelector<HTMLLinkElement>(`#favicon-${format}`),
  }))
  const darkTheme = matchMedia('(prefers-color-scheme: dark)')
  let lit = false
  let destination = app.notificationDestinationRevision

  const render = () => {
    const urls = favicons[darkTheme.matches ? 'dark' : 'light'][lit ? 'lit' : 'normal']
    for (const { format, link } of icons) {
      const href = new URL(urls[format], document.baseURI).href
      if (link && link.href !== href) link.href = href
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
    } else if (change.type === 'notification' && change.threadId === app.activeId
      && (document.hidden || standby.active) && !lit) {
      lit = true
      render()
    }
  })
  render()
  return clear
}
