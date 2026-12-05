import { Preferences } from '../storage/preferences.ts'
import { byId } from './elements.ts'
import { mountSidebarOptions } from './sidebar-options.ts'
import { standby } from './standby.ts'

const widthPreference = 'display.sidebar-width'
const minimumWidth = 260
const maximumWidth = 620
const defaultWidth = 320

export function mountSidebarLayout(layout: HTMLElement, mobile: MediaQueryList, initialDrawer: boolean,
  preferences = new Preferences(),
) {
  const sidebar = byId('sidebar')
  const main = layout.querySelector('main')!
  const opener = byId<HTMLButtonElement>('show-threads')
  const closer = byId<HTMLButtonElement>('close-sidebar')
  const separator = byId('sidebar-resize')
  const options = mountSidebarOptions(preferences)
  let drawerOpen = initialDrawer
  let desktopOpen = true
  let width: number

  function setWidth(value: number, save = false) {
    if (standby.active) return
    width = Math.round(Math.min(maximumWidth, Math.max(minimumWidth, value)))
    layout.style.setProperty('--sidebar-width', `${width}px`)
    separator.setAttribute('aria-valuenow', String(width))
    if (save) preferences.set(widthPreference, String(width))
  }
  const saved = Number(preferences.get(widthPreference))
  setWidth(Number.isFinite(saved) && saved > 0 ? saved : defaultWidth)

  function update() {
    if (standby.active) return
    const open = mobile.matches ? drawerOpen : desktopOpen
    if (!open) options.close()
    layout.dataset.sidebar = open ? 'open' : 'closed'
    sidebar.inert = !open
    main.inert = mobile.matches && open
    opener.setAttribute('aria-expanded', String(open))
  }

  function showDrawer(open: boolean, focus?: HTMLElement) {
    if (drawerOpen === open) return
    drawerOpen = open
    update()
    if (mobile.matches) (focus ?? (open ? byId('threads-heading') : opener)).focus({ preventScroll: true })
  }

  function close() {
    if (mobile.matches) showDrawer(false)
    else {
      desktopOpen = false
      update()
      opener.focus({ preventScroll: true })
    }
  }

  function open() {
    if (mobile.matches) showDrawer(true)
    else {
      desktopOpen = true
      update()
      closer.focus({ preventScroll: true })
    }
  }
  opener.onclick = open
  closer.onclick = close
  byId('sidebar-backdrop').onclick = close

  layout.addEventListener('keydown', event => {
    if (!mobile.matches || !drawerOpen) return
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      close()
    }
    if (event.key !== 'Tab') return
    const controls = [...sidebar.querySelectorAll<HTMLElement>('button, input, select, a[href], summary, [tabindex]')]
      .filter(control => !control.matches(':disabled') && control.getClientRects().length && control.tabIndex >= 0)
    const first = controls[0]
    const last = controls.at(-1)
    if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
      event.preventDefault()
      const destination = event.shiftKey ? last : first
      destination?.focus()
    }
  })

  separator.onkeydown = event => {
    const next = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: minimumWidth, End: maximumWidth }[event.key]
    if (next === undefined) return
    event.preventDefault()
    setWidth(next, true)
  }

  separator.onpointerdown = event => {
    if (event.button !== 0) return
    separator.setPointerCapture(event.pointerId)
    const start = event.clientX
    const initialWidth = width
    separator.onpointermove = move => setWidth(initialWidth + move.clientX - start)
  }
  separator.onlostpointercapture = () => {
    separator.onpointermove = null
    setWidth(width, true)
  }

  mobile.addEventListener('change', () => {
    if (standby.active) return
    const focus = document.activeElement
    update()
    if (focus === separator) (sidebar.inert ? opener : closer).focus({ preventScroll: true })
    else if (sidebar.inert && sidebar.contains(focus)) opener.focus({ preventScroll: true })
    else if (main.inert && main.contains(focus)) closer.focus({ preventScroll: true })
  })
  update()

  return {
    get drawerOpen() { return mobile.matches && drawerOpen },
    open, showDrawer, update, options,
  }
}
