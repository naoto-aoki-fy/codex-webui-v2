import type { Approval, UserInputRequest } from '../codex/client.ts'
import type { ServerRequest } from '../protocol/generated/mvp.ts'
import type { AppState } from '../state/app.ts'
import { standby } from './standby.ts'

export function mountRequestAutoDisplay(app: AppState, displayedThread: () => string | null | undefined) {
  let thread: string | null = null
  let shown = new WeakSet<ServerRequest>()
  let scheduled = false

  function syncThread() {
    const displayed = displayedThread()
    if (displayed !== undefined && displayed !== thread) {
      thread = displayed
      shown = new WeakSet()
    }
    return displayed
  }

  function displayed(request: ServerRequest) {
    if (request.params.threadId === syncThread()) shown.add(request)
  }

  function watch(openQuestion: (request: UserInputRequest) => void, openApproval: (request: Approval) => void) {
    function check() {
      scheduled = false
      if (standby.active || app.connection !== 'connected') return
      const id = syncThread()
      if (!id || document.querySelector('dialog[open]')) return
      const candidates = [...app.requests.values()].filter(request => request.params.threadId === id && !shown.has(request))
      const question = candidates.find(request => request.method === 'item/tool/requestUserInput')
      if (question) openQuestion(question)
      else {
        const approval = candidates.find(request => request.method !== 'item/tool/requestUserInput')
        if (approval) openApproval(approval)
      }
    }

    function schedule() {
      if (scheduled) return
      scheduled = true
      queueMicrotask(check)
    }

    for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('close', schedule)
    app.subscribe(change => {
      if (change.type === 'requests' || change.type === 'selection' || change.type === 'threads') schedule()
    })
    return schedule
  }

  return { displayed, watch }
}
