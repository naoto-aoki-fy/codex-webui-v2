import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = process.argv[2] ?? 'codex'
const version = '0.171.0'
if (execFileSync(cli, ['--version'], { encoding: 'utf8' }).trim() !== `codex-cli ${version}`) {
  throw new Error(`Use Codex CLI ${version} to regenerate the protocol.`)
}

const operations = {
  initialize: 'InitializeResponse',
  'command/exec': 'CommandExecResponse',
  'command/exec/write': 'CommandExecWriteResponse',
  'command/exec/terminate': 'CommandExecTerminateResponse',
  'fs/getMetadata': 'FsGetMetadataResponse',
  'fs/readDirectory': 'FsReadDirectoryResponse',
  fuzzyFileSearch: 'FuzzyFileSearchResponse',
  'environment/info': 'EnvironmentInfoResponse',
  'project/list': 'ProjectListResponse',
  'project/read': 'ProjectReadResponse',
  'project/create': 'ProjectCreateResponse',
  'project/update': 'ProjectUpdateResponse',
  'project/delete': 'ProjectDeleteResponse',
  'project/move': 'ProjectMoveResponse',
  'thread/metadata/update': 'ThreadMetadataUpdateResponse',
  'thread/name/set': 'ThreadSetNameResponse',
  'thread/archive': 'ThreadArchiveResponse',
  'thread/unarchive': 'ThreadUnarchiveResponse',
  'threadSection/list': 'ThreadSectionListResponse',
  'thread/section/move': 'ThreadSectionMoveResponse',
  'thread/search': 'ThreadSearchResponse',
  'thread/readState/update': 'ThreadReadStateUpdateResponse',
  'thread/list': 'ThreadListResponse',
  'thread/loaded/list': 'ThreadLoadedListResponse',
  'thread/goal/get': 'ThreadGoalGetResponse',
  'thread/goal/set': 'ThreadGoalSetResponse',
  'thread/goal/clear': 'ThreadGoalClearResponse',
  'thread/backgroundTerminals/list': 'ThreadBackgroundTerminalsListResponse',
  'thread/backgroundTerminals/terminate': 'ThreadBackgroundTerminalsTerminateResponse',
  'thread/compact/start': 'ThreadCompactStartResponse',
  'thread/read': 'ThreadReadResponse',
  'thread/start': 'ThreadStartResponse',
  'thread/fork': 'ThreadForkResponse',
  'thread/resume': 'ThreadResumeResponse',
  'thread/turns/list': 'ThreadTurnsListResponse',
  'thread/items/list': 'ThreadItemsListResponse',
  'thread/items/read': 'ThreadItemsReadResponse',
  'mcpServerStatus/list': 'ListMcpServerStatusResponse',
  'config/mcpServer/reload': 'McpServerRefreshResponse',
  'skills/list': 'SkillsListResponse',
  'skills/config/write': 'SkillsConfigWriteResponse',
  'plugin/installed': 'PluginInstalledResponse',
  'plugin/read': 'PluginReadResponse',
  'app/list': 'AppsListResponse',
  'account/read': 'GetAccountResponse',
  'account/rateLimits/read': 'GetAccountRateLimitsResponse',
  'memory/status': 'MemoryStatusResponse',
  'remoteControl/status/read': 'RemoteControlStatusReadResponse',
  'remoteControl/client/list': 'RemoteControlClientsListResponse',
  'modelProvider/capabilities/read': 'ModelProviderCapabilitiesReadResponse',
  'modelProvider/list': 'ModelProviderListResponse',
  'modelProvider/default/set': 'ConfigWriteResponse',
  'model/list': 'ModelListResponse',
  'collaborationMode/list': 'CollaborationModeListResponse',
  'experimentalFeature/list': 'ExperimentalFeatureListResponse',
  'review/start': 'ReviewStartResponse',
  'turn/steer': 'TurnSteerResponse',
  'turn/start': 'TurnStartResponse',
  'turn/interrupt': 'TurnInterruptResponse',
}
const notifications = [
  'command/exec/outputDelta',
  'error', 'thread/started', 'thread/name/updated', 'thread/status/changed',
  'thread/archived', 'thread/unarchived', 'thread/deleted', 'thread/reverted',
  'thread/section/changed', 'thread/readState/changed',
  'project/changed', 'thread/project/updated',
  'turn/started', 'turn/completed', 'model/rerouted', 'item/started', 'item/completed',
  'item/agentMessage/delta', 'item/commandExecution/outputDelta',
  'item/fileChange/patchUpdated', 'turn/plan/updated', 'item/plan/delta',
  'item/reasoning/summaryPartAdded', 'item/reasoning/summaryTextDelta',
  'thread/goal/updated', 'thread/goal/cleared',
  'mcpServer/startupStatus/updated', 'skills/changed', 'app/list/updated',
  'account/updated', 'account/rateLimits/updated', 'remoteControl/status/changed',
  'serverRequest/resolved', 'thread/settings/updated', 'thread/tokenUsage/updated',
]
const serverRequests = {
  'item/commandExecution/requestApproval': 'CommandExecutionRequestApprovalResponse',
  'item/fileChange/requestApproval': 'FileChangeRequestApprovalResponse',
  'item/tool/requestUserInput': 'ToolRequestUserInputResponse',
}

const checkout = mkdtempSync(join(tmpdir(), 'codex-webui-types-'))
try {
  execFileSync(cli, ['app-server', 'generate-ts', '--experimental', '--out', checkout])
  const files = new Map()
  const roots = new Set(['v2/ModelProviderError.ts'])
  const imports = new Map()
  function collect(file) {
    if (files.has(file)) return
    const source = readFileSync(join(checkout, file), 'utf8')
    files.set(file, source)
    for (const match of source.matchAll(/from "([^"]+)"/g)) {
      collect(normalize(join(dirname(file), `${match[1]}.ts`)))
    }
  }
  function select(union, methods) {
    const source = readFileSync(join(checkout, `${union}.ts`), 'utf8')
    const variants = new Map([...source.matchAll(/\{ "method": "([^"]+)"[^}]+\}/g)]
      .map(match => [match[1], match[0]]))
    return methods.map(method => {
      const variant = variants.get(method)
      const params = variant?.match(/"?params"?\??: (\w+)/)?.[1]
      if (params === 'undefined') return variant
      const path = source.match(new RegExp(`import type \\{ ${params} \\} from "([^"]+)"`))?.[1]
      if (!path) throw new Error(`Missing generated params for ${method}`)
      imports.set(params, path)
      roots.add(`${path.slice(2)}.ts`)
      return variant
    }).join('\n  | ')
  }
  const client = select('ClientRequest', Object.keys(operations))
  const events = select('ServerNotification', notifications)
  const requests = select('ServerRequest', Object.keys(serverRequests))
  function results(entries) {
    return Object.entries(entries).map(([method, type]) => {
      const path = ['initialize', 'fuzzyFileSearch'].includes(method) ? `./${type}` : `./v2/${type}`
      imports.set(type, path)
      roots.add(`${path.slice(2)}.ts`)
      return `  "${method}": ${type}`
    }).join('\n')
  }
  const responseMap = results(operations)
  const serverRequestMap = results(serverRequests)
  imports.set('RequestId', './RequestId')
  roots.add('RequestId.ts')
  for (const file of roots) collect(file)
  files.set('mvp.ts', [
    '// Generated by scripts/generate-protocol.mjs from Codex CLI ' + version + '.',
    ...[...imports].map(([type, path]) => `import type { ${type} } from "${path}"`),
    '', 'export type { RequestId }',
    `export type ClientRequest =\n  | ${client}`,
    `export type ServerNotification =\n  | ${events}`,
    `export type ServerRequest =\n  | ${requests}`,
    `export type Results = {\n${responseMap}\n}`,
    `export type ServerRequestResults = {\n${serverRequestMap}\n}`,
    '',
  ].join('\n'))

  const out = fileURLToPath(new URL('../src/protocol/generated/', import.meta.url))
  mkdirSync(out, { recursive: true })
  for (const old of readdirSync(out, { recursive: true, withFileTypes: true })) {
    if (!old.isFile()) continue
    const path = join(old.parentPath, old.name)
    if (!files.has(path.slice(out.length))) rmSync(path)
  }
  for (const [file, source] of files) {
    mkdirSync(dirname(join(out, file)), { recursive: true })
    writeFileSync(join(out, file), source)
  }
} finally {
  rmSync(checkout, { recursive: true, force: true })
}
