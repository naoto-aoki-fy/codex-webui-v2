import { standby } from './standby.ts'
import type { AppState } from '../state/app.ts'
import type { BackgroundTerminals } from '../state/background-terminals.ts'
import { byId } from './elements.ts'
import { mountToolCatalogs } from './tool-catalogs.ts'
import { element, setText } from './text-block.ts'

export function mountThreadInspections(app: AppState, dialog: HTMLDialogElement) {
  const host = byId('thread-inspections')
  const section = element('details')
  const title = element('summary')
  title.textContent = 'Background Processes'
  const status = element('p')
  status.setAttribute('role', 'status')
  const feedback = element('p')
  feedback.setAttribute('role', 'status')
  const rows = element('ul')
  const more = element('button')
  more.type = 'button'
  more.textContent = 'More background processes'
  const refresh = element('button')
  refresh.type = 'button'
  refresh.textContent = 'Refresh background processes'
  section.append(title, status, feedback, rows, more, refresh)
  host.append(section)
  const renderTools = mountToolCatalogs(app, host, () => dialog.open && !host.hidden)
  let owner: BackgroundTerminals | undefined
  let shown: BackgroundTerminals['list']['value']
  const visible = () => dialog.open && !host.hidden && section.open
  const loadVisible = () => {
    if (visible() && owner && !owner.stopping && owner.list.state === 'unread') void owner.read()
  }
  refresh.onclick = () => { if (visible()) void owner?.read() }
  more.onclick = () => { if (visible()) void owner?.read(true) }
  section.ontoggle = loadVisible
  dialog.addEventListener('close', () => standby.render(() => {
    if (!dialog.open) {
      section.open = false
      renderTools(false)
    }
  }))

  return (active: boolean) => {
    host.hidden = !active
    renderTools(active && dialog.open)
    const next = active && dialog.open ? app.backgroundTerminals : undefined
    if (owner !== next) {
      section.open = false
      owner = next
    }
    const list = owner?.list
    const state = list?.state ?? 'unread'
    setText(status, !owner ? 'Connect to App Server to view background processes.'
      : state === 'unread' ? 'Not retrieved.'
        : state === 'loading' ? 'Loading background processes…'
          : state === 'unsupported' ? 'This App Server does not support background process listing.'
            : state === 'error' ? 'Could not retrieve background processes. Refresh to restart the list.'
              : list?.value?.data.length ? '' : 'No background processes reported.')
    status.hidden = !status.textContent
    setText(feedback, owner?.feedback ?? '')
    feedback.hidden = !feedback.textContent
    refresh.disabled = !owner || owner.stopping || state === 'loading'
    more.hidden = !list?.value?.nextCursor
    more.disabled = refresh.disabled
    if (shown !== list?.value) {
      shown = list?.value
      const target = owner
      rows.replaceChildren(...(shown?.data ?? []).map(row => {
        const entry = element('li')
        const command = element('code')
        command.textContent = row.command
        const metadata = element('p')
        metadata.textContent = [
          `Working directory · ${row.cwd}`, `Process ID · ${row.processId}`,
          row.osPid == null ? '' : `OS PID · ${row.osPid}`,
          row.cpuPercent == null ? '' : `CPU · ${row.cpuPercent}%`,
          row.rssKb == null ? '' : `Resident memory · ${row.rssKb.toLocaleString()} KB`,
        ].filter(Boolean).join(' · ')
        const stop = element('button')
        stop.type = 'button'
        stop.textContent = 'Stop…'
        stop.setAttribute('aria-label', `Stop process ${row.processId}…`)
        stop.onclick = () => {
          if (visible() && owner === target && target?.canStop(row)
            && window.confirm(`Stop background process ${row.processId}?\n${row.command}\n${row.cwd}`)) {
            void target.stop(row, visible)
          }
        }
        entry.append(command, metadata, stop)
        return entry
      }))
    }
    const data = shown?.data ?? []
    rows.hidden = !data.length
    for (const [index, stop] of Array.from(rows.querySelectorAll('button')).entries()) {
      stop.disabled = !owner?.canStop(data[index])
    }
    loadVisible()
  }
}
