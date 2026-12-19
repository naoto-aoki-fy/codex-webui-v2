export const functionalAreas = [
  'connection', 'threads', 'fork', 'history', 'composer', 'workspace',
  'providers', 'goals-skills', 'approvals-subagents', 'notifications', 'demo',
]
export const areas = [...functionalAreas, 'persistence', 'mobile', 'protocol', 'markdown']

// Keep these rules tied to consumers, not folder names. Anything not listed falls back to full.
// Favicons are the narrow exception to the shared icons rule.
const faviconAssets = /^icons\/(?:favicon-(?:light|dark)(?:-notification)?\.(?:png|svg)|apple-touch-icon\.png)$/
const featureRules = [
  [/^src\/demo\//, 'demo'],
  [/^src\/ui\/(?:browser-notifications|favicon)\.ts$/, 'notifications'],
  [/^src\/ui\/page-title\.ts$/, 'threads notifications'],
  [/^src\/ui\/fork-toast\.ts$/, 'fork threads composer connection mobile'],
  [/^src\/(?:state|ui)\/connection-details\.ts$/, 'connection providers'],
  [/^src\/ui\/connection-diagnostics\.ts$/, 'connection workspace'],
  [/^src\/diagnostics\/(?:response-log|log-file)\.ts$/, 'connection history providers'],
  [/^src\/ui\/model-picker-log\.ts$/, 'connection composer providers'],
  [/^src\/ui\/sidebar-layout\.ts$/, 'threads persistence mobile demo'],
  [/^src\/ui\/sidebar-options\.ts$/, 'threads connection persistence mobile demo'],
  [/^src\/(?:state\/(?:directory-threads|projects)|ui\/projects)\.ts$/, 'threads workspace persistence'],
  // List state also supplies fork titles, history archive state and provider routing after reconnect.
  [/^src\/state\/thread-lists\.ts$/, 'threads workspace persistence fork history connection providers'],
  [/^src\/(?:state\/thread-route|ui\/thread-navigation)\.ts$/, 'threads fork history composer workspace providers approvals-subagents notifications demo'],
  [/^src\/storage\/fork-attempts\.ts$/, 'fork persistence'],

  // Reconciliation also drives reconnect checkpoints, approvals and restored fork content.
  [/^src\/state\/(?:conversation|reconnect-history)\.ts$/, 'history connection fork composer approvals-subagents notifications goals-skills providers'],
  [/^src\/history\/(?:loading|metadata)\.ts$/, 'history connection fork threads approvals-subagents providers'],
  [/^src\/history\/scripts\/extract\.py$/, 'history connection fork providers'],
  [/^src\/history\/(?:command\.ts|scripts\/(?:macos|storage|windows)\.py)$/, 'history threads connection workspace'],
  [/^src\/(?:codex\/sqlite-thread-list\.ts|history\/scripts\/thread-list\.py)$/, 'threads history notifications connection'],
  [/^src\/ui\/(?:timeline|items)\.ts$/, 'history fork workspace goals-skills approvals-subagents composer markdown'],
  [/^src\/ui\/(?:diff|item-timestamp)\.ts$/, 'history approvals-subagents'],
  // The same renderer is used for live items, reopened history and links into the workspace.
  [/^src\/ui\/(?:markdown|markdown-previews|math-formulas|preview-controls)\.ts$/, 'history workspace connection mobile demo markdown'],
  [/^src\/ui\/(?:markdown-loader|markdown-math|mathjax-loader|answer-notation|answer-citation)\.ts$/, 'history workspace demo markdown'],
  [/^src\/ui\/(?:answer-visualization|visualization-document)\.ts$/, 'history workspace connection threads mobile approvals-subagents markdown'],
  [/^src\/ui\/(?:conversation-diagrams|diagram-svg|mermaid-config|mermaid-renderer)\.ts$|^src\/ui\/mermaid-(?:color|frame|palette|svg)\.mjs$/, 'history workspace connection mobile demo markdown'],
  [/^src\/(?:workspace\/file-reference|ui\/(?:conversation-file|file-text))\.ts$/, 'history workspace goals-skills markdown'],
  [/^src\/state\/turn-citations\.ts$/, 'history workspace connection markdown'],
  [/^src\/ui\/markdown-file\.ts$/, 'workspace history connection mobile markdown'],

  [/^src\/(?:state|ui)\/composer\.ts$/, 'composer providers threads fork persistence workspace goals-skills'],
  [/^src\/ui\/message-recovery\.ts$/, 'composer persistence'],
  [/^src\/state\/message-drafts\.ts$/, 'composer persistence workspace providers goals-skills'],
  [/^src\/state\/new-thread\.ts$/, 'threads composer workspace providers persistence fork'],
  [/^src\/(?:state|ui)\/attachments\.ts$/, 'workspace composer persistence'],
  [/^src\/codex\/image-input\.ts$/, 'workspace composer history persistence'],
  [/^src\/codex\/workspace-path\.ts$/, 'workspace threads composer history'],
  [/^src\/workspace\/(?:filesystem\.ts|scripts\/probe\.py)$/, 'workspace composer threads history goals-skills connection'],
  [/^src\/workspace\/scripts\/(?:read|upload)\.py$/, 'workspace composer history goals-skills'],
  [/^src\/(?:workspace\/preview-image|ui\/(?:file-preview|file-search|workspace))\.ts$/, 'workspace history composer threads goals-skills markdown'],
  [/^src\/codex\/command-exec\.ts$/, 'workspace history threads goals-skills connection protocol'],

  [/^src\/codex\/(?:policies|providers|run-configuration|turn-errors)\.ts$/, 'providers composer threads fork history approvals-subagents goals-skills persistence'],
  [/^src\/(?:state\/thread-catalogs|ui\/(?:policies|providers|usage))\.ts$/, 'providers composer threads fork persistence'],
  [/^src\/ui\/code-review\.ts$/, 'providers approvals-subagents history'],
  [/^src\/(?:state\/(?:background-terminals|detail|thread-mcp)|ui\/(?:thread-inspections|tool-catalogs))\.ts$/, 'providers connection goals-skills'],
  [/^src\/(?:state|ui)\/skills\.ts$/, 'goals-skills composer workspace history persistence'],
  // Vite imports the Python helper as raw source for the browser's native goal-text commands.
  [/^src\/(?:goals\/goal-texts\.(?:py|ts)|ui\/(?:goal-texts|thread-goal)\.ts)$/, 'goals-skills history composer'],
  [/^src\/state\/subagents\.ts$/, 'approvals-subagents threads history composer'],
  [/^src\/ui\/(?:approvals|request-auto-display|user-input)\.ts$/, 'approvals-subagents history notifications'],
]

const fullRules = [
  [/^(?:src\/(?:main|page-connection|state\/app|ui\/(?:app|elements|standby|text-block)|storage\/preferences|codex\/(?:client|initialize|wire))\.ts|src\/style\.css|index\.html)$/, 'shared application infrastructure'],
  [/^src\/ui\/(?:threads|thread-menu)\.ts$/, 'shared thread sidebar and conversation actions'],
  [/^src\/(?:transport|rpc|protocol)\//, 'shared transport, RPC or protocol'],
  [/^(?:tests\/(?:browser|fixtures)\/|icons\/)/, 'shared browser fixtures or assets'],
  [/^(?:scripts\/test-(?:impact|select)[^/]*\.(?:mjs|py)|tests\/unit\/test-(?:impact|select)\.test\.ts|AGENTS\.md)$/, 'test-selection infrastructure'],
  [/^(?:package(?:-lock)?\.json|(?:playwright|vite|vitest)\.config\.[^/]+|tsconfig[^/]*\.json|\.gitignore|\.npmrc|src\/vite-env\.d\.ts|scripts\/generate-protocol\.mjs)$|^(?:\.github|deploy)\//, 'dependencies or global configuration'],
]

const nonRuntimeRules = [
  [/^(?:README\.md|LICENSE|public\/THIRD-PARTY-NOTICES\.txt)$|^docs\//, 'documentation or licensing only'],
  [/^public\/_headers$/, 'Cloudflare Pages delivery only'],
  [/^previews\//, 'design previews outside the served application'],
  [/^tests\/(?:unit|python|native)\//, 'separate unit, Python or native test inputs'],
]

export const isBrowserSpec = path => /^tests\/browser\/.+\.(?:spec|test)\.[cm]?[jt]sx?$/s.test(path)

export function classifyPath(path) {
  if (faviconAssets.test(path)) return { kind: 'areas', areas: ['notifications'], reason: 'reviewed feature consumers' }
  const full = fullRules.find(([pattern]) => pattern.test(path))
  if (full) return { kind: 'full', reason: full[1] }
  const feature = featureRules.find(([pattern]) => pattern.test(path))
  if (feature) return { kind: 'areas', areas: feature[1].split(' '), reason: 'reviewed feature consumers' }
  const nonRuntime = nonRuntimeRules.find(([pattern]) => pattern.test(path))
  if (nonRuntime) return { kind: 'non-runtime', reason: nonRuntime[1] }
  return { kind: 'full', reason: 'unmapped path' }
}
