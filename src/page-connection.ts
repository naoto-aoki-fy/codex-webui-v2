import type { AppState } from './state/app.ts'

const disconnectWindowMs = 5_000

export function reconnectOnPageReturn(
  app: Pick<AppState, 'connection' | 'connect' | 'subscribe'>,
  document: Pick<Document, 'visibilityState' | 'addEventListener'>,
  window: Pick<Window, 'addEventListener'>,
) {
  let visibility = document.visibilityState
  let returnHandled = false
  let cancelWatch: (() => void) | undefined

  function resetReturn() {
    cancelWatch?.()
    returnHandled = false
  }

  function connect() {
    returnHandled = true
    cancelWatch?.()
    if (app.connection !== 'connecting') void app.connect()
  }

  document.addEventListener('visibilitychange', () => {
    const previous = visibility
    visibility = document.visibilityState
    if (previous !== 'hidden' && visibility === 'hidden') resetReturn()
    if (previous !== 'hidden' || visibility !== 'visible' || returnHandled) return
    if (app.connection !== 'connected') {
      connect()
      return
    }

    // Use elapsed wall time even if the browser delays timers during sleep.
    const deadline = Date.now() + disconnectWindowMs
    const unsubscribe = app.subscribe(change => {
      // Connection transitions publish a threads change after updating session state.
      if (change.type !== 'threads') return
      if (app.connection === 'connecting') {
        returnHandled = true
        cancel()
      } else if (app.connection === 'disconnected' && Date.now() < deadline) {
        // Let the disconnect handler finish invalidating the old session first.
        queueMicrotask(() => {
          if (cancelWatch === cancel && app.connection === 'disconnected') connect()
        })
      }
    })
    const timeout = setTimeout(() => cancel(), disconnectWindowMs)
    const cancel = () => {
      unsubscribe()
      clearTimeout(timeout)
      cancelWatch = undefined
    }
    cancelWatch = cancel
  })

  window.addEventListener('pagehide', resetReturn)
  window.addEventListener('pageshow', event => {
    // A visibility return can already have started or finished the restoration.
    if (event.persisted && !returnHandled) connect()
  })
}
