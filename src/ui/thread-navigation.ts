import type { AppState } from '../state/app.ts'
import { parseThreadRoute, threadHash } from '../state/thread-route.ts'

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

export function mountThreadNavigation(app: AppState, display: (id: string | null, error: string) => void) {
  let endpoint = app.connectionEndpoint
  let scope = scopeFor(endpoint, true)
  let reading = false
  let invalid = false

  function write(replace: boolean) {
    const hash = threadHash(app.activeId)
    if (replace || location.hash !== hash) {
      if (replace) history.replaceState({ scope }, '', hash)
      else history.pushState({ scope }, '', hash)
    }
  }

  function read(initial = false) {
    if (!initial && history.state?.scope && history.state.scope !== scope) {
      write(true)
      display(app.activeId, '')
      return
    }
    let id: string | null
    invalid = false
    try {
      const route = parseThreadRoute(location.hash)
      id = route === undefined && initial ? app.activeId : route ?? null
    } catch {
      invalid = true
      id = null
    }
    reading = true
    if (id !== app.activeId) void app.select(id)
    reading = false
    if (!invalid) write(true)
    display(id, invalid ? 'Invalid thread link. Select a conversation from the thread list.' : '')
  }

  app.subscribe(change => {
    if (change.type !== 'selection' || reading) return
    if (endpoint !== app.connectionEndpoint) {
      endpoint = app.connectionEndpoint
      scope = scopeFor(endpoint, false)
      invalid = false
      write(true)
    } else if (app.connection === 'connecting') {
      if (!invalid) write(true)
    } else {
      invalid = false
      write(false)
    }
    display(app.activeId, invalid ? 'Invalid thread link. Select a conversation from the thread list.' : '')
  })

  window.addEventListener('popstate', () => read())
  window.addEventListener('hashchange', () => read())
  return { initialize: () => read(true) }
}
