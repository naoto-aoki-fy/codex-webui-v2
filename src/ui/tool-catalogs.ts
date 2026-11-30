import type { AppState } from '../state/app.ts'
import type { Detail } from '../state/detail.ts'
import { mcpKey } from '../state/thread-mcp.ts'
import { element, setText } from './text-block.ts'

export function disclosure(name: string) {
  const node = element('details')
  const title = element('summary')
  title.textContent = name
  node.append(title)
  return { node, title }
}

export function action(text: string, run: () => void) {
  const button = element('button')
  button.type = 'button'
  button.textContent = text
  button.onclick = run
  return button
}

export function statusLine() {
  const node = element('p')
  node.setAttribute('role', 'status')
  return node
}

export function showStatus(node: HTMLElement, detail?: Detail<unknown>['state'], ready = '') {
  setText(node, detail === 'ready' ? ready : detail === 'loading' ? 'Loading…'
    : detail === 'unsupported' ? 'This App Server does not support this read.'
      : detail === 'error' ? 'Could not retrieve this information.' : 'Not retrieved.')
  node.hidden = !node.textContent
}

function describeInventory(name: string, rows: { name: string; description?: string | null }[], empty: string) {
  const section = element('section')
  const title = element('h3')
  title.textContent = name
  section.append(title)
  if (!rows.length) {
    const text = element('p')
    text.textContent = empty
    section.append(text)
  } else {
    const list = element('ul')
    for (const row of rows) {
      const item = element('li')
      item.textContent = row.description ? `${row.name} · ${row.description}` : row.name
      list.append(item)
    }
    section.append(list)
  }
  return section
}

const connectionLabels = { notStarted: 'Not started', starting: 'Starting', connected: 'Connected',
  authenticationRequired: 'Authentication required', failed: 'Failed', cancelled: 'Cancelled', disabled: 'Disabled' }
const authLabels = { unknown: 'Unknown', unsupported: 'Unsupported', notLoggedIn: 'Not logged in',
  bearerToken: 'Bearer token', oAuth: 'OAuth' }

type Mcp = NonNullable<AppState['threadMcp']>
type McpRow = NonNullable<Mcp['list']['value']>['data'][number]

export function mountToolCatalogs(app: AppState, host: HTMLElement, parentVisible: () => boolean) {
  const tools = disclosure('Tools').node
  const mcp = disclosure('MCP').node
  const status = statusLine()
  const rows = element('div')
  let owner: Mcp | undefined
  const visible = () => parentVisible() && tools.open && mcp.open
  const refresh = action('Refresh MCP servers', () => { void owner?.read() })
  const more = action('More MCP servers', () => { void owner?.read(true) })
  mcp.append(status, rows, more, refresh)
  tools.append(mcp)
  host.append(tools)

  tools.ontoggle = () => { if (!tools.open) mcp.open = false }
  mcp.ontoggle = () => {
    if (visible() && owner?.list.state === 'unread') void owner.read()
  }

  function mountServer(initial: McpRow) {
    const key = mcpKey(initial)
    const { node, title } = disclosure('')
    const entry = element('div', 'mcp-server')
    const connection = element('p')
    const authentication = element('p')
    const state = statusLine()
    const inventory = element('div')
    let row = initial
    let previous: NonNullable<ReturnType<Mcp['details']['get']>>['value']
    const canRead = () => visible() && node.open && node.isConnected
    const load = () => { if (canRead()) void owner?.readDetail(row) }
    const refreshDetail = action('Refresh MCP server details', load)
    node.ontoggle = () => {
      if (canRead() && !owner?.details.has(key)) load()
    }
    node.append(state, inventory, refreshDetail)
    entry.append(node, connection, authentication)

    return {
      node: entry,
      render(next: McpRow) {
        row = next
        setText(title, `${row.name} · ${row.environmentId ?? 'Thread-wide'}`)
        setText(connection, `Connection · ${row.runtimeStatus ? connectionLabels[row.runtimeStatus] : 'Unknown'}`)
        setText(authentication, `Authentication · ${authLabels[row.authStatus]}`)
        const detail = owner?.details.get(key)
        showStatus(state, detail?.state, detail?.value === null ? 'This registration is no longer reported.' : '')
        refreshDetail.disabled = detail?.state === 'loading' || owner?.list.state === 'loading'
        if (previous === detail?.value) return
        previous = detail?.value
        inventory.replaceChildren()
        if (!previous) return
        inventory.append(
          describeInventory('Tools', previous.tools, previous.toolsFailed ? 'Tool discovery failed.' : 'No tools reported.'),
          describeInventory('Resources', previous.resources, 'No resources reported.'),
          describeInventory('Resource Templates', previous.resourceTemplates, 'No resource templates reported.'),
        )
      },
    }
  }

  const entries = new Map<string, ReturnType<typeof mountServer>>()
  return (active: boolean) => {
    const next = active ? app.threadMcp : undefined
    if (owner !== next) {
      owner = next
      if (owner) owner.visible = visible
      mcp.open = tools.open = false
      entries.clear()
      rows.replaceChildren()
    }
    if (!active) {
      mcp.open = tools.open = false
      return
    }
    const detail = owner?.list
    showStatus(status, detail?.state, detail?.value?.data.length ? '' : 'No MCP servers reported.')
    refresh.disabled = !owner || detail?.state === 'loading'
    more.disabled = refresh.disabled
    more.hidden = !detail?.value?.nextCursor
    const keys = new Set<string>()
    for (const row of detail?.value?.data ?? []) {
      const key = mcpKey(row)
      keys.add(key)
      let entry = entries.get(key)
      if (!entry) {
        entry = mountServer(row)
        entries.set(key, entry)
        rows.append(entry.node)
      }
      entry.render(row)
    }
    for (const [key, entry] of entries) {
      if (keys.has(key)) continue
      entry.node.remove()
      entries.delete(key)
    }
  }
}
