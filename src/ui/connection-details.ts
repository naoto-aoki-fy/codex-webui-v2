import { standby } from './standby.ts'
import type { RateLimitWindow } from '../protocol/generated/v2/RateLimitWindow.ts'
import type { AppState } from '../state/app.ts'
import type { ConnectionDetails } from '../state/connection-details.ts'
import { action, statusLine } from './tool-catalogs.ts'
import { byId } from './elements.ts'
import { element, setText } from './text-block.ts'

const accountTypes = { apiKey: 'API key', chatgpt: 'ChatGPT', amazonBedrock: 'Amazon Bedrock', gcp: 'Google Cloud' }
const remoteStates = { disabled: 'Disabled', connecting: 'Connecting', connected: 'Connected', errored: 'Connection error' }

export function accountStatus(account: ConnectionDetails['account']['value']) {
  if (!account) return []
  return [
    account.account ? 'Authenticated' : account.requiresOpenaiAuth ? 'Unauthenticated' : 'No account reported.',
    account.requiresOpenaiAuth ? 'OpenAI authentication required' : 'OpenAI authentication optional',
  ]
}

function rateWindow(label: string, window: RateLimitWindow | null) {
  if (!window) return
  const duration = window.windowDurationMins == null ? label : `${window.windowDurationMins} min window`
  const reset = window.resetsAt == null ? 'reset time not reported' : `resets ${new Date(window.resetsAt * 1000).toLocaleString()}`
  return `${duration} · ${window.usedPercent}% used · ${reset}`
}

export function mountConnectionDetails(app: AppState, dialog: HTMLDialogElement) {
  let owner: ConnectionDetails | undefined
  let endpoint = app.connectionEndpoint
  const host = byId('connection-details')

  function section<K extends 'account' | 'rates' | 'memory' | 'remote' | 'clients' | 'providerCapabilities'>(
    name: string, key: K, load: (details: ConnectionDetails) => unknown,
    lines: (value: NonNullable<ConnectionDetails[K]['value']>) => string[],
    available: (details: ConnectionDetails) => boolean = () => true,
    unavailable = 'No connected remote environment is registered.',
    firstOnly = false,
  ) {
    const node = element('details')
    const title = element('summary')
    title.textContent = name
    const status = element('p')
    status.setAttribute('role', 'status')
    const output = element('ul')
    output.hidden = true
    const refresh = element('button')
    refresh.type = 'button'
    refresh.textContent = `Refresh ${name.toLowerCase()}`
    refresh.onclick = () => { if (dialog.open && node.open && owner && !refresh.disabled) void load(owner) }
    node.append(title, status, output, refresh)
    const authenticationDetail = key === 'account' || key === 'rates'
    node.ontoggle = () => {
      if (node.open && dialog.open && owner && !refresh.disabled
        && (!firstOnly || owner[key].state === 'unread')) void load(owner)
    }
    let previous: unknown
    let signature = ''
    return {
      node,
      render() {
        const detail = owner?.[key]
        const enabled = !!owner && app.connection === 'connected' && available(owner)
        refresh.disabled = !enabled || detail?.state === 'loading'
        refresh.hidden = !enabled
        const state = detail?.state ?? 'unread'
        if (authenticationDetail && enabled && state === 'unread' && dialog.open && node.open) {
          queueMicrotask(() => {
            if (dialog.open && node.open && owner && app.connection === 'connected'
              && owner[key].state === 'unread') void load(owner)
          })
        }
        setText(status, app.connection !== 'connected' ? 'Connect to App Server to view this section.'
          : !enabled ? unavailable
            : state === 'unread' ? 'Not retrieved.'
              : state === 'loading' ? 'Loading…'
                : state === 'unsupported' ? 'This App Server does not support this read.'
                  : state === 'error' ? 'Could not retrieve this information.' : '')
        status.hidden = !status.textContent
        const value = enabled && (!authenticationDetail || state === 'ready') ? detail?.value : undefined
        if (previous !== value) {
          previous = value
          const rows = value === undefined ? [] : lines(value as NonNullable<ConnectionDetails[K]['value']>)
          const next = JSON.stringify(rows)
          if (signature !== next) {
            signature = next
            output.replaceChildren(...rows.map(text => {
              const item = element('li')
              item.textContent = text
              return item
            }))
            output.hidden = !rows.length
          }
        }
      },
    }
  }

  const account = section('Account', 'account', details => details.readAccount(), value => {
    const { account } = value
    const status = accountStatus(value)
    if (!account) return status
    const fields = [accountTypes[account.type], ...status]
    if (account.type === 'chatgpt') {
      fields.push(`Plan · ${account.planType}`)
      if (account.email) fields.push(account.email)
      if (account.workspaceName) fields.push(`Workspace · ${account.workspaceName}`)
    }
    if (account.type === 'amazonBedrock') {
      fields.push(account.usesCodexManagedCredentials ? 'Codex-managed credentials' : 'External credentials')
    }
    return fields
  })

  const rates = section('Rate limits', 'rates', details => details.readRates(), buckets =>
    [...buckets].flatMap(([id, bucket]) => {
      const windows = [rateWindow('Primary window', bucket.primary), rateWindow('Secondary window', bucket.secondary)]
        .filter((window): window is string => !!window)
      return windows.length ? windows.map(window => `${bucket.limitName || id} · ${window}`)
        : [`${bucket.limitName || id} · No windows reported`]
    }))
  const memory = section('Memory', 'memory', details => details.readMemory(), value => [
    value.v2Ready ? 'Ready' : 'Not ready',
    `Consolidated threads · ${value.v2ConsolidatedThreads.toLocaleString()}`,
  ])
  const remote = section('Remote Control', 'remote', details => details.readRemote(), value => [remoteStates[value.status]])
  const clients = section('Registered clients', 'clients', details => details.readClients(), ({ data }) =>
    data.length ? data.map(entry => [entry.displayName || entry.clientId, entry.deviceType, entry.platform].filter(Boolean).join(' · '))
      : ['No registered clients reported.'],
    details => !!details.remote.value?.environmentId && details.remote.value.status === 'connected')
  const more = element('button')
  more.type = 'button'
  more.textContent = 'More registered clients'
  more.onclick = () => { void owner?.readClients(true) }
  clients.node.append(more)
  remote.node.append(clients.node)
  const capabilities = section('Provider capabilities', 'providerCapabilities', details => details.readProviderCapabilities(),
    ({ imageGeneration, webSearch }) => [
      `Image generation · ${imageGeneration ? 'Supported' : 'Unavailable'}`,
      `Web search · ${webSearch ? 'Supported' : 'Unavailable'}`,
    ], () => !app.changingDefaultProvider, 'Wait for the provider default change to finish.', true)
  dialog.addEventListener('close', () => standby.render(() => {
    if (!dialog.open) account.node.open = rates.node.open = capabilities.node.open = false
  }))
  const sections = [account, rates, memory, remote, clients, capabilities]
  const reloadStatus = statusLine()
  const reload = action('Reload MCP servers…', () => {
    if (dialog.open && app.canReloadMcp
      && window.confirm('Reload MCP configuration for all loaded threads?')) void app.reloadMcp()
  })
  const mcp = element('section')
  mcp.append(reload, reloadStatus)
  byId('connection-account').append(account.node, rates.node)
  host.append(memory.node, remote.node, capabilities.node, mcp)
  return () => {
    if (owner !== app.connectionDetails) {
      owner = app.connectionDetails
      for (const { node } of sections) {
        if (endpoint !== app.connectionEndpoint || !dialog.open || (node !== account.node && node !== rates.node)) {
          node.open = false
        }
      }
      endpoint = app.connectionEndpoint
    }
    for (const entry of sections) entry.render()
    reload.disabled = !app.canReloadMcp
    const reloadMessage = app.mcpReload === 'pending' ? 'Reloading MCP configuration…'
      : app.mcpReload === 'done' ? 'MCP configuration reloaded.'
        : app.mcpReload === 'unsupported' ? 'This App Server does not support MCP reload.'
          : app.mcpReload === 'unconfirmed'
            ? 'Could not confirm MCP reload. Refresh MCP servers in a thread before reloading again.' : ''
    setText(reloadStatus, reloadMessage)
    reloadStatus.hidden = !reloadMessage
    clients.node.hidden = !owner?.remote.value
    more.hidden = owner?.remote.value?.status !== 'connected' || !owner.clients.value?.nextCursor
    more.disabled = owner?.clients.state === 'loading'
  }
}
