import type { Preferences } from '../storage/preferences.ts'
import { byId } from './elements.ts'

const pinPreference = 'display.sidebar-pins'

export function mountSidebarOptions(preferences: Preferences) {
  const trigger = byId<HTMLButtonElement>('sidebar-options-toggle')
  const header = trigger.closest<HTMLElement>('.sidebar-header')!
  const panel = byId('sidebar-options')
  const strip = byId('sidebar-pins')
  const saved = new Set(preferences.get(pinPreference).split(','))
  const controls = [...panel.querySelectorAll<HTMLElement>('[data-sidebar-action]')].map(action => {
    const key = action.dataset.sidebarAction!
    const pin = action.nextElementSibling as HTMLButtonElement
    const shortcut = action.cloneNode(true) as HTMLElement
    const label = shortcut.querySelector('.sidebar-option-label')!
    const name = label.textContent!
    label.remove()
    shortcut.removeAttribute('id')
    shortcut.classList.add('icon-button')
    shortcut.setAttribute('aria-label', name)
    if (key === 'status') {
      shortcut.tabIndex = 0
      shortcut.querySelector('.connection-state-label')!.classList.add('visually-hidden')
    } else shortcut.title = name
    strip.append(shortcut)
    return { key, action, pin, shortcut }
  })

  function renderPins() {
    for (const { key, pin, shortcut } of controls) {
      shortcut.hidden = !saved.has(key)
      pin.setAttribute('aria-pressed', String(!shortcut.hidden))
    }
    strip.hidden = controls.every(({ shortcut }) => shortcut.hidden)
  }
  renderPins()

  function close(restoreFocus = false) {
    if (panel.hidden) return
    panel.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    if (restoreFocus) trigger.focus()
  }

  strip.addEventListener('focusin', event => {
    if (!(event.target instanceof HTMLElement)) return
    const shortcut = event.target.getBoundingClientRect()
    const viewport = strip.getBoundingClientRect()
    if (shortcut.left < viewport.left) strip.scrollBy({ left: shortcut.left - viewport.left })
    else if (shortcut.right > viewport.right) strip.scrollBy({ left: shortcut.right - viewport.right })
  })

  for (const { key, action, pin } of controls) {
    pin.title = pin.getAttribute('aria-label')!
    pin.onclick = () => {
      if (saved.has(key)) saved.delete(key)
      else saved.add(key)
      preferences.set(pinPreference, controls.filter(control => saved.has(control.key)).map(control => control.key).join(','))
      renderPins()
    }
    action.addEventListener('click', event => {
      if (key === 'status' || action.matches(':disabled, [aria-disabled="true"]')
        || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      close(true)
    })
  }

  trigger.onclick = () => {
    if (!panel.hidden) return close()
    panel.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
  }
  header.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || panel.hidden) return
    event.preventDefault()
    event.stopPropagation()
    close(true)
  })
  document.addEventListener('click', event => {
    if (event.target instanceof Node && !panel.contains(event.target) && !trigger.contains(event.target)) close()
  }, { capture: true })
  header.addEventListener('focusout', event => {
    if (event.relatedTarget instanceof Node && !header.contains(event.relatedTarget)) close()
  })
  return { close, trigger }
}
