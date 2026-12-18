import type { AppState, ForkToast } from '../state/app.ts'
import { threadHash } from '../state/thread-route.ts'
import { byId } from './elements.ts'

const duration = 10_000

export function mountForkToast(app: AppState, focusHeading: () => void) {
  const region = byId('fork-toast')
  const message = byId('fork-toast-message')
  const announcement = byId('fork-announcement')
  const open = byId<HTMLAnchorElement>('open-fork')
  const close = byId<HTMLButtonElement>('close-fork-toast')
  let displayed: ForkToast | undefined
  let timer: number | undefined
  let remaining = duration
  let started = 0
  let hovering = false
  let precedingFocus: HTMLElement | undefined

  function pause() {
    if (timer === undefined) return
    window.clearTimeout(timer)
    timer = undefined
    remaining = Math.max(0, remaining - (performance.now() - started))
  }

  function resume() {
    const toast = displayed
    if (!toast || timer !== undefined || hovering || region.contains(document.activeElement)) return
    started = performance.now()
    const timeout = window.setTimeout(() => {
      if (timer !== timeout) return
      timer = undefined
      app.dismissForkToast(toast)
    }, remaining)
    timer = timeout
  }

  region.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'mouse') return
    hovering = true
    pause()
  })
  region.addEventListener('pointerleave', event => {
    if (event.pointerType !== 'mouse') return
    hovering = false
    resume()
  })
  region.addEventListener('focusin', event => {
    if (event.relatedTarget instanceof HTMLElement && !region.contains(event.relatedTarget)) precedingFocus = event.relatedTarget
    pause()
  })
  region.addEventListener('focusout', event => {
    if (!(event.relatedTarget instanceof Node) || !region.contains(event.relatedTarget)) queueMicrotask(resume)
  })
  close.onclick = () => {
    const toast = displayed
    if (!toast) return
    if (region.contains(document.activeElement)) precedingFocus?.focus({ preventScroll: true })
    app.dismissForkToast(toast)
  }

  return () => {
    const next = app.forkToast
    if (next === displayed) return
    pause()
    displayed = next
    const hadFocus = region.contains(document.activeElement)
    region.hidden = !next
    if (!next) {
      announcement.textContent = ''
      hovering = false
      precedingFocus = undefined
      if (hadFocus) focusHeading()
      return
    }
    message.textContent = announcement.textContent = `Fork created from "${next.sourceName}".`
    open.href = threadHash(next.destinationId)
    remaining = duration
    resume()
  }
}
