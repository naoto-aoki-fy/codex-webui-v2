import { standby } from './standby.ts'
import type { AppState } from '../state/app.ts'
import type { Detail } from '../state/detail.ts'
import { pluginKey } from '../state/thread-catalogs.ts'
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
  const catalogs = mountThreadCatalogs(app, tools, () => parentVisible() && tools.open)
  host.append(tools)

  tools.ontoggle = () => standby.render(() => {
    if (!tools.open) {
      mcp.open = false
      catalogs.collapse()
    }
  })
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
    catalogs.render(active)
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

type Catalogs = NonNullable<AppState['threadCatalogs']>
type Plugin = NonNullable<Catalogs['plugins']['value']>['plugins'][number]
type CatalogSection = 'skills' | 'plugins' | 'apps'

function textLine(text: string) {
  const node = element('p')
  node.textContent = text
  return node
}

function mountThreadCatalogs(app: AppState, tools: HTMLDetailsElement, parentVisible: () => boolean) {
  let owner: Catalogs | undefined
  const sections = {
    skills: section('Skills', 'skills', () => { void owner?.readSkills(true) }, () => { void owner?.readSkills() }),
    plugins: section('Plugins', 'plugins', () => { void owner?.readPlugins() }),
    apps: section('Apps', 'apps', () => { void owner?.readApps() }),
  }
  const more = action('More apps', () => { if (visible('apps')) void owner?.readApps(true) })
  sections.apps.node.append(more)
  const visible = (section: CatalogSection) => parentVisible() && sections[section].node.open

  function section(name: string, key: CatalogSection, refresh: () => void, first = refresh) {
    const { node } = disclosure(name)
    const status = statusLine()
    const rows = element('div')
    const button = action(`Refresh ${name.toLowerCase()}`, () => { if (visible(key)) refresh() })
    node.append(status, rows, button)
    node.ontoggle = () => {
      if (visible(key) && owner?.[key].state === 'unread') first()
    }
    tools.append(node)
    return { node, rows, render(empty: string) {
      const detail = owner?.[key]
      const missingCwd = key !== 'apps' && owner && !owner.cwd
      showStatus(status, missingCwd ? 'ready' : detail?.state, missingCwd ? 'Thread working directory unavailable.' : empty)
      button.disabled = !owner || !!missingCwd || detail?.state === 'loading'
    } }
  }

  function pluginEntry(initial: Plugin) {
    const key = pluginKey(initial)
    const { node, title } = disclosure('')
    const summary = textLine('')
    const state = statusLine()
    const content = element('div')
    let plugin = initial
    let shown: NonNullable<ReturnType<Catalogs['pluginDetails']['get']>>['value']
    const load = () => { if (visible('plugins') && node.open && node.isConnected) void owner?.readPlugin(plugin) }
    const refresh = action('Refresh plugin details', load)
    node.ontoggle = () => { if (!owner?.pluginDetails.has(key)) load() }
    node.append(summary, state, content, refresh)
    return { node, render(row: Plugin) {
      plugin = row
      setText(title, `${row.displayName} · ${row.marketplacePath ?? row.marketplace}`)
      setText(summary, [row.enabled ? 'Enabled' : 'Disabled', row.description].filter(Boolean).join(' · '))
      const detail = owner?.pluginDetails.get(key)
      showStatus(state, detail?.state)
      refresh.disabled = detail?.state === 'loading' || owner?.plugins.state === 'loading'
      if (shown === detail?.value) return
      shown = detail?.value
      content.replaceChildren()
      if (!shown) return
      if (shown.description) content.append(textLine(shown.description))
      if (shown.skills.length) content.append(describeInventory('Skills', shown.skills, ''))
      if (shown.apps.length) content.append(describeInventory('Apps', shown.apps, ''))
      if (shown.mcpServers.length) content.append(describeInventory('MCP servers', shown.mcpServers.map(name => ({ name })), ''))
    } }
  }

  const plugins = new Map<string, ReturnType<typeof pluginEntry>>()
  let skillsShown: Catalogs['skills']['value']
  let appsShown: Catalogs['apps']['value']
  function collapse() {
    for (const { node } of Object.values(sections)) node.open = false
  }
  return {
    collapse,
    render(active: boolean) {
      const next = active ? app.threadCatalogs : undefined
      if (owner !== next) {
        owner = next
        if (owner) owner.visible = visible
        collapse()
      }
      const skills = owner?.skills.value
      sections.skills.render([
        skills?.skills.length ? '' : 'No skills reported.',
        skills?.errors ? 'Some skill locations could not be read.' : '',
      ].filter(Boolean).join(' '))
      if (skills !== skillsShown) {
        skillsShown = skills
        sections.skills.rows.replaceChildren(...(skills?.skills ?? []).map(row => {
          const { node } = disclosure(row.name)
          node.append(textLine(row.description ?? ''), textLine([
            row.enabled ? 'Enabled' : 'Disabled', `Scope · ${row.scope}`, `Path · ${row.path}`,
            row.pluginId ? `Plugin · ${row.pluginId}` : '',
          ].filter(Boolean).join(' · ')))
          return node
        }))
      }

      const installed = owner?.plugins.value
      sections.plugins.render([
        installed?.plugins.length ? '' : 'No installed plugins reported.',
        installed?.errors ? 'Some marketplaces could not be read.' : '',
      ].filter(Boolean).join(' '))
      const keys = new Set<string>()
      for (const row of installed?.plugins ?? []) {
        const key = pluginKey(row)
        keys.add(key)
        let entry = plugins.get(key)
        if (!entry) {
          entry = pluginEntry(row)
          plugins.set(key, entry)
          sections.plugins.rows.append(entry.node)
        }
        entry.render(row)
      }
      for (const [key, entry] of plugins) {
        if (keys.has(key)) continue
        entry.node.remove()
        plugins.delete(key)
      }

      const apps = owner?.apps.value
      sections.apps.render(apps?.data.length ? '' : 'No apps reported.')
      more.hidden = !apps?.nextCursor
      more.disabled = owner?.apps.state === 'loading'
      if (apps !== appsShown) {
        appsShown = apps
        sections.apps.rows.replaceChildren(...(apps?.data ?? []).map(row => {
          const { node, title } = disclosure(row.name)
          title.textContent = `${row.name} · ${row.isEnabled ? 'Enabled' : 'Disabled'} · ${row.isAccessible ? 'Accessible' : 'Inaccessible'}`
          if (row.description) node.append(textLine(row.description))
          node.append(textLine(row.pluginDisplayNames.length ? `Plugins · ${row.pluginDisplayNames.join(', ')}` : 'No owning plugins reported.'))
          return node
        }))
      }
    },
  }
}
