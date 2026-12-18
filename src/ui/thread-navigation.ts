import type { AppState } from '../state/app.ts'
import { newThreadHash, parseNewThreadRoute, parseThreadRoute, threadHash, type NewThreadTarget } from '../state/thread-route.ts'

const scopeKey = 'codex-webui.v2.navigation-scope'

function scopeFor(endpoint: string, reuse: boolean): string {
  const token = crypto.randomUUID?.() ?? String(crypto.getRandomValues(new Uint32Array(4)))
  try {
    const saved = JSON.parse(sessionStorage.getItem(scopeKey) ?? 'null')
    if (reuse && saved?.endpoint === endpoint && typeof saved.token === 'string') return saved.token
    sessionStorage.setItem(scopeKey, JSON.stringify({ endpoint, token }))
  } catch {
    // Tab-local navigation still works when session storage is unavailable.
  }
  return token
}

export type NewThreadRoute = { hash: string; target: NewThreadTarget }

export function mountThreadNavigation(app: AppState,
  display: (id: string | null, error: string, newThread?: NewThreadRoute) => void,
) {
  if (app.demo) {
    const showSelection = () => display(app.activeId, '')
    app.subscribe(change => { if (change.type === 'selection') showSelection() })
    return { initialize: showSelection, openNew: () => {}, cancelNew: () => {} }
  }
  let endpoint = app.connectionEndpoint
  let scope = scopeFor(endpoint, true)
  let reading = false
  let invalid = false
  let newThread: NewThreadRoute | undefined
  let cancelingNew = false
  let renderedHash: string
  const invalidMessage = () => invalid ? 'Invalid navigation link. Select a conversation from the thread list.' : ''

  function write(replace: boolean) {
    const hash = threadHash(app.activeId)
    if (replace || location.hash !== hash) {
      if (replace) history.replaceState({ scope }, '', hash)
      else history.pushState({ scope }, '', hash)
    }
    renderedHash = hash
  }

  function read(initial = false) {
    const state = history.state
    const canceledNew = cancelingNew
    cancelingNew = false
    if (!initial && state?.scope && state.scope !== scope) {
      if (newThread || invalid) app.leaveForkSource()
      newThread = undefined
      invalid = false
      write(true)
      display(app.activeId, '')
      return
    }
    let id: string | null
    let explicit = false
    const previousNewThread = newThread
    const wasInvalid = invalid
    invalid = false
    try {
      const hash = location.hash
      const target = parseNewThreadRoute(hash)
      if (target !== undefined) {
        const fromDisplayedThread = !initial && !newThread && renderedHash === threadHash(app.activeId)
        const from = state?.scope === scope && state.from !== undefined ? state.from
          : fromDisplayedThread ? app.activeId : undefined
        if (newThread?.hash !== hash) newThread = { hash, target }
        id = typeof from === 'string' ? from : null
        history.replaceState({ scope, from }, '', hash)
      } else {
        newThread = undefined
        const route = parseThreadRoute(hash)
        id = route === undefined && initial ? app.activeId : route ?? null
        explicit = typeof route === 'string' && !canceledNew && (!initial || state?.scope !== scope)
      }
    } catch {
      invalid = true
      newThread = undefined
      id = null
    }
    renderedHash = location.hash
    if (id === app.activeId && (newThread !== previousNewThread || invalid !== wasInvalid)) app.leaveForkSource()
    reading = true
    if (explicit || id !== app.activeId) void app.select(id, explicit)
    reading = false
    if (!invalid && !newThread) write(true)
    display(id, invalidMessage(), newThread)
  }

  app.subscribe(change => {
    if (change.type !== 'selection' || reading) return
    if (endpoint !== app.connectionEndpoint) {
      endpoint = app.connectionEndpoint
      scope = scopeFor(endpoint, false)
      invalid = false
      newThread = undefined
      write(true)
    } else if (app.connection === 'connecting') {
      if (!invalid && !newThread) write(true)
    } else {
      invalid = false
      const replace = !!newThread
      newThread = undefined
      write(replace)
    }
    display(app.activeId, invalidMessage(), newThread)
  })

  window.addEventListener('popstate', () => read())
  window.addEventListener('hashchange', () => { if (location.hash !== renderedHash) read() })
  return {
    initialize: () => read(true),
    openNew: (target: NewThreadTarget) => {
      if (newThread) {
        history.replaceState(history.state, '', newThreadHash(target))
        read()
        return
      }
      // Give the composer a route to return to.
      if (invalid || location.hash !== threadHash(app.activeId)) write(true)
      history.pushState({ scope, from: app.activeId }, '', newThreadHash(target))
      read()
    },
    cancelNew: () => {
      if (!newThread || location.hash !== newThread.hash) return
      cancelingNew = true
      if (history.state?.from !== undefined) history.back()
      else {
        history.replaceState({ scope }, '', threadHash(null))
        read()
      }
    },
  }
}
