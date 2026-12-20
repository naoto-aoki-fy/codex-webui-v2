import { spawnSync, type SpawnSyncOptions } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { gitChanges, planSelection, readPlaywrightInventory, runCommand } from '../../scripts/test-impact.mjs'

const favicon = 'icons/favicon-dark.svg'
const recovery = 'src/ui/message-recovery.ts'
const markdown = 'src/ui/markdown.ts'
const markdownMath = 'src/ui/markdown-math.ts'
const goalHelper = 'src/goals/goal-texts.py'
const changedSpec = 'tests/browser/mixed.spec.ts'
const sharedThreads = 'src/ui/threads.ts'
const sharedThreadsReason = 'shared thread sidebar and conversation actions'
const goalReopen = 'a late save acknowledgment leaves a reopened goal editor open'
const forkTitleCases = ['rejected', 'malformed'].map(failure => `opens the confirmed fork when its title save is ${failure}`)
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function repo() {
  const cwd = mkdtempSync(join(tmpdir(), 'codex-impact-git-test-'))
  folders.push(cwd)
  function git(...args: string[]) {
    const result = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr || result.error?.message)
    return result.stdout.trim()
  }
  function put(path: string, body = path) {
    const file = join(cwd, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, body)
  }
  git('init', '-q')
  git('config', 'user.name', 'Selector fixture')
  git('config', 'user.email', 'selector-fixture@example.test')
  git('config', 'commit.gpgsign', 'false')
  const files = [favicon, recovery, markdown, goalHelper, changedSpec, 'README.md', '.gitignore']
  for (const file of files) put(file, file === '.gitignore' ? 'ignored/\n' : file)
  git('add', '--', ...files)
  git('commit', '-qm', 'baseline')
  const base = git('rev-parse', 'HEAD')
  const edit = (path: string) => put(path, 'changed ' + path)
  const changes = (ref = base) => gitChanges(cwd, ref, spawnSync, gitEnv)
  return { cwd, git, put, base, edit, changes }
}

const cases = [
  { title: 'starts cleanly', file: 'startup.spec.ts', tags: ['connection', 'smoke'], suite: 'direct' },
  { title: 'badge event', file: 'mixed.spec.ts', tags: ['notifications'] },
  { title: 'recovers draft', file: 'mixed.spec.ts', tags: ['composer', 'persistence'] },
  { title: 'remembers theme', file: 'mixed.spec.ts', tags: ['notifications', 'persistence'] },
  { title: 'reopens Markdown', file: 'timeline.spec.ts', tags: ['history'], project: 'chrome' },
  { title: 'reopens Markdown', file: 'timeline.spec.ts', tags: ['history'], project: 'second' },
  { title: 'links to files', file: 'workspace.spec.ts', tags: ['workspace'] },
  { title: 'uses saved goal text', file: 'extras.spec.ts', tags: ['goals-skills'] },
  { title: 'opens a child', file: 'extras.spec.ts', tags: ['approvals-subagents'] },
]

type FixtureCase = typeof cases[number] & { owner?: string, noAttempt?: boolean, intentionalSkip?: boolean }
type FixtureProject = { name: string, dependencies: string[], teardown: string | null }

function playwrightReport(cwd: string, samples: FixtureCase[], execution = false) {
  return {
    config: { rootDir: join(cwd, 'tests/browser'), workers: 1, projects: [{ name: '', retries: 0 }] }, errors: [],
    suites: samples.map(sample => {
      const specs = [{
        title: sample.title, file: sample.file, tags: sample.tags,
        tests: [{
          projectName: sample.project ?? '', status: sample.intentionalSkip ? 'skipped' : 'expected',
          expectedStatus: sample.intentionalSkip ? 'skipped' : 'passed',
          results: execution && !sample.noAttempt ? [{ workerIndex: 0, status: 'passed' }] : [],
        }],
      }]
      const file = sample.owner ?? sample.file
      return sample.suite ? { file, specs: [], suites: [{ title: sample.suite, specs }] } : { file, specs }
    }),
  }
}

function plan(project: ReturnType<typeof repo>, samples = cases) {
  return planSelection('impact', project.changes().changedPaths, readPlaywrightInventory(playwrightReport(project.cwd, samples), project.cwd))
}

const names = (result: ReturnType<typeof plan>) => result.selected.map(item => item.titlePath.at(-1))

test.each(['vite.config.ts', 'deploy/nginx.conf.example', 'deploy/nginx.rootless.conf.example'])(
  'plans full browser impact for the delivery configuration %s', path => {
    const project = repo()
    project.put(path)
    const result = plan(project)
    expect(result).toMatchObject({
      mode: 'full', fallbacks: [{ path, reason: 'dependencies or global configuration' }],
    })
    expect(result.selected).toHaveLength(cases.length)
  },
)

function discoverPlaywright(cwd: string) {
  const cli = createRequire(import.meta.url).resolve('@playwright/test/cli')
  const folder = mkdtempSync(join(tmpdir(), 'codex-impact-real-discovery-'))
  folders.push(folder)
  const report = join(folder, 'discovered.json')
  const discovery = spawnSync(process.execPath, [cli, 'test', '--list', '--forbid-only', '--reporter=json'], {
    cwd, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report },
    encoding: 'utf8', timeout: 15_000,
  })
  expect(discovery.status, discovery.error?.message || discovery.stderr || discovery.stdout).toBe(0)
  const json = JSON.parse(readFileSync(report, 'utf8'))
  expect(json.errors).toEqual([])
  return readPlaywrightInventory(json, cwd)
}

test('includes the exact cross-feature consumers from installed Playwright discovery', () => {
  const cwd = fileURLToPath(new URL('../../', import.meta.url))
  const inventory = discoverPlaywright(cwd)
  const endpointApprovals = 'switches servers, restores endpoint-specific drafts and recovers from a failed URL'
  const cases = [
    {
      path: 'src/ui/approvals.ts', area: 'approvals-subagents', spec: 'webui.spec.ts',
      titles: [endpointApprovals, ...['1440×900', '390×760'].map(viewport => `follows OS palette changes at ${viewport}`)],
    },
    {
      path: 'src/ui/request-auto-display.ts', area: 'approvals-subagents', spec: 'webui.spec.ts',
      titles: [endpointApprovals, ...[1280, 390].map(width => `freezes both views during standby and restores live state at ${width}px`)],
    },
    {
      path: 'src/ui/message-recovery.ts', area: 'composer', spec: 'history-metadata.spec.ts',
      titles: ['default', 'conflict', 'missing', 'before-ack'].map(mode =>
        `corrects acknowledged Plan posts from rollout ${mode} evidence`),
    },
    {
      path: 'src/ui/page-title.ts', area: 'threads', spec: 'webui.spec.ts',
      titles: ['searches Workspace files and inserts a quoted path over selected draft text'],
    },
    {
      path: 'src/ui/diagram-svg.ts', area: 'mobile', spec: 'webui.spec.ts',
      titles: ['shows and enlarges diagrams with keyboard controls at 320px'],
    },
    {
      path: 'src/ui/markdown-previews.ts', area: 'mobile', spec: 'webui.spec.ts',
      titles: ['opens, copies and closes saved Markdown previews at 320px'],
    },
    {
      path: 'src/ui/markdown.ts', area: 'connection', spec: 'webui.spec.ts',
      titles: ['retires Markdown preview rendering on Standby'],
    },
    {
      path: 'src/ui/preview-controls.ts', area: 'workspace', spec: 'webui.spec.ts',
      titles: ['reads Markdown preview files only on click and retires an expanded read on disconnect'],
    },
    {
      path: 'src/ui/markdown-file.ts', area: 'markdown', spec: 'webui.spec.ts',
      titles: ['previews Markdown files through Workspace and conversation links in dark at 390px',
        'bounds Markdown file transfers and retires pending reads on replacement, close and Standby'],
    },
    {
      path: 'src/ui/mermaid-frame.mjs', area: 'demo', spec: 'demo.spec.ts',
      titles: ['loads and reloads the lazy demo from a production build at a Pages subpath'],
    },
    {
      path: 'src/ui/mermaid-palette.mjs', area: 'mobile', spec: 'webui.spec.ts',
      titles: ['matches the Japanese Mermaid palette and updates the enlarged diagram at 390px'],
    },
    {
      path: 'src/state/thread-lists.ts', area: 'fork', spec: 'webui.spec.ts',
      titles: forkTitleCases,
    },
    {
      path: 'src/ui/fork-toast.ts', area: 'fork', spec: 'webui.spec.ts',
      titles: ['overlays the current conversation and pauses the fork toast for hover and keyboard focus'],
    },
  ]
  for (const { path, area, spec, titles } of cases) {
    const result = planSelection('impact', [{ path, statuses: [{ source: 'unstaged', status: 'M' }] }], inventory)
    expect(result.mode, path).toBe('affected')
    for (const title of titles) {
      expect(result.selected, `${path} must include ${title}`).toContainEqual(expect.objectContaining({
        project: '', spec: `tests/browser/${spec}`, titlePath: [title],
        reasons: expect.arrayContaining([`area:${area}`]),
      }))
    }
  }

  const demo = planSelection('impact', [{ path: 'src/demo/transport.ts',
    statuses: [{ source: 'unstaged', status: 'M' }] }], inventory)
  expect(demo.mode).toBe('affected')
  expect(demo.selected.filter(item => item.reasons.includes('area:demo')).map(item => item.titlePath)).toEqual(
    inventory.filter(item => item.spec === 'tests/browser/demo.spec.ts').map(item => item.titlePath),
  )
  expect(demo.selected.filter(item => item.reasons.includes('area:demo'))).toHaveLength(8)

  expect(planSelection('impact', [{ path: 'src/ui/thread-menu.ts', statuses: [{ source: 'unstaged', status: 'M' }] }], inventory))
    .toMatchObject({ mode: 'full', fallbacks: [{ path: 'src/ui/thread-menu.ts', reason: sharedThreadsReason }] })

  const shared = planSelection('impact', [{ path: sharedThreads, statuses: [{ source: 'unstaged', status: 'M' }] }], inventory)
  expect(shared).toMatchObject({
    mode: 'full', fallbacks: [{ path: sharedThreads, reason: sharedThreadsReason }],
    counts: { discovered: inventory.length, uniquePlanned: inventory.length },
  })
  expect(shared.selected).toContainEqual(expect.objectContaining({
    project: '', spec: 'tests/browser/websocket-compression.spec.ts',
    titlePath: ['negotiates binary and text upgrades, falls back once on a legacy proxy, and sends each operation once'],
    tags: expect.arrayContaining(['connection', 'protocol', 'threads']), reasons: ['full'],
  }))
  expect(shared.selected).toContainEqual(expect.objectContaining({
    project: '', spec: 'tests/browser/phase9.spec.ts', titlePath: [goalReopen],
    tags: expect.arrayContaining(['goals-skills']), reasons: ['full'],
  }))
}, 20_000)

test('compares the installed JSON reporter tags without normalizing a second @', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'codex-impact-tag-fixture-'))
  folders.push(cwd)
  const playwright = createRequire(import.meta.url).resolve('@playwright/test')
  writeFileSync(join(cwd, 'playwright.config.cjs'), "module.exports = { testDir: '.' }\n")
  writeFileSync(join(cwd, 'tag-catalog.spec.cjs'), `
    const { test } = require(${JSON.stringify(playwright)})
    test('genuine smoke', { tag: ['@connection', '@smoke'] }, () => {})
    test('malformed feature', { tag: '@@history' }, () => {})
    test('malformed smoke', { tag: ['@history', '@@smoke'] }, () => {})
    test('functional with an unrelated @filename title token', { tag: '@history' }, () => {})
  `)
  const inventory = discoverPlaywright(cwd)
  expect(inventory).toHaveLength(4)
  const byTitle = new Map(inventory.map(item => [item.titlePath.at(-1), item]))
  expect(byTitle.get('malformed feature')?.tags).toEqual(['@history'])
  expect(byTitle.get('malformed smoke')?.tags).toEqual(['history', '@smoke'])
  expect(byTitle.get('functional with an unrelated @filename title token')?.tags).toEqual(['filename', 'history'])
  expect(() => planSelection('impact', [], inventory)).toThrow('Missing recognized functional tags')
  const classified = inventory.filter(item => item.titlePath.at(-1) !== 'malformed feature')
  expect(() => planSelection('impact', [], classified.filter(item => !item.tags.includes('smoke'))))
    .toThrow('The @smoke inventory is empty')
  expect(names(planSelection('impact', [], classified))).toEqual(['genuine smoke'])
}, 20_000)

test('uses smoke for an explicitly reported empty Git change set or documented non-runtime paths', () => {
  const project = repo()
  expect(plan(project)).toMatchObject({ mode: 'smoke', reason: 'no Git changes; smoke only', changedPaths: [] })
  project.edit('previews/unrelated design.svg')
  project.edit('docs/notes.md')
  project.edit('public/_headers')
  project.edit('ignored/secret')
  const result = plan(project)
  expect(result.mode).toBe('smoke')
  expect(result.changedPaths.map(x => [x.path, x.inclusion.kind])).toEqual([
    ['docs/notes.md', 'non-runtime'], ['previews/unrelated design.svg', 'non-runtime'], ['public/_headers', 'non-runtime'],
  ])
  expect(names(result)).toEqual(['starts cleanly'])
})

test('selects only notifications and smoke for each favicon or touch icon, but not shared icons', () => {
  const project = repo()
  const inventory = readPlaywrightInventory(playwrightReport(project.cwd, cases), project.cwd)
  const select = (path: string) => planSelection('impact', [{ path, statuses: [{ source: 'unstaged', status: 'M' }] }], inventory)
  const iconPaths = ['icons/apple-touch-icon.png', ...['light', 'dark'].flatMap(theme =>
    ['', '-notification'].flatMap(suffix => ['png', 'svg'].map(ext => `icons/favicon-${theme}${suffix}.${ext}`)),
  )]
  for (const path of iconPaths) {
    const result = select(path)
    expect(result, path).toMatchObject({ mode: 'affected', fallbacks: [], affectedAreas: [{ area: 'notifications', paths: [path] }] })
    expect(names(result), path).toEqual(['starts cleanly', 'badge event', 'remembers theme'])
  }

  const sharedIcon = 'icons/pin.svg'
  expect(select(sharedIcon)).toMatchObject({
    mode: 'full', fallbacks: [{ path: sharedIcon, reason: 'shared browser fixtures or assets' }],
    counts: { discovered: cases.length, uniquePlanned: cases.length },
  })
})

test('deduplicates composer/persistence overlap', () => {
  const project = repo()
  project.edit(recovery)
  const result = plan(project)
  expect(result.counts).toEqual({
    discovered: cases.length, uniquePlanned: 3,
    groups: { smoke: 1, 'area:composer': 1, 'area:persistence': 2 },
  })
  expect(names(result)).toEqual(['starts cleanly', 'recovers draft', 'remembers theme'])
  expect(result.selected[1].reasons).toEqual(['area:composer', 'area:persistence'])
})

test('includes both Markdown renderers and workspace consumers and follows the raw Python helper to goals', () => {
  const project = repo()
  project.edit(markdown)
  project.edit(markdownMath)
  project.edit(goalHelper)
  const result = plan(project)
  expect(result.affectedAreas).toEqual(expect.arrayContaining([
    { area: 'history', paths: [goalHelper, markdownMath, markdown] },
    { area: 'workspace', paths: [markdownMath, markdown] },
    { area: 'demo', paths: [markdownMath, markdown] },
    { area: 'connection', paths: [markdown] },
    { area: 'mobile', paths: [markdown] },
    { area: 'markdown', paths: [markdownMath, markdown] },
    { area: 'goals-skills', paths: [goalHelper] },
  ]))
  expect(names(result)).toEqual(['starts cleanly', 'recovers draft', 'reopens Markdown', 'reopens Markdown', 'links to files', 'uses saved goal text'])
  expect(result.selected.filter(item => item.titlePath[0] === 'reopens Markdown').map(item => item.project))
    .toEqual(['chrome', 'second'])
})

test('falls back visibly for shared thread UI, including indirect goal coverage', () => {
  const project = repo()
  project.edit(sharedThreads)
  const result = plan(project, [...cases, { title: goalReopen, file: 'phase9.spec.ts', tags: ['goals-skills', 'protocol'] }])
  expect(result).toMatchObject({
    mode: 'full', fallbacks: [{ path: sharedThreads, reason: sharedThreadsReason }],
    counts: { discovered: cases.length + 1, uniquePlanned: cases.length + 1 },
  })
  expect(result.selected.find(item => item.titlePath[0] === goalReopen)?.reasons).toEqual(['full'])
})

test('selects both fork title cases for an indirect thread-list state change', () => {
  const path = 'src/state/thread-lists.ts'
  const project = repo()
  project.edit(path)
  const samples = forkTitleCases.map(title => ({ title, file: 'webui.spec.ts', tags: ['fork', 'protocol'] }))
  const result = plan(project, [...cases, ...samples])
  expect(result.mode).toBe('affected')
  expect(result.affectedAreas).toContainEqual({ area: 'fork', paths: [path] })
  expect(result.selected.filter(item => item.spec === 'tests/browser/webui.spec.ts').map(item => [item.titlePath[0], item.reasons]))
    .toEqual(forkTitleCases.map(title => [title, ['area:fork']]))
})

test('unions committed, staged, reversed unstaged, and untracked changes with their original statuses', () => {
  const project = repo()
  project.edit(favicon)
  project.git('add', '--', favicon)
  project.git('commit', '-qm', 'committed favicon')
  project.edit(recovery)
  project.git('add', '--', recovery)
  // The working tree is now identical to HEAD for this path. A single diff would miss it.
  project.put(recovery)
  const created = 'tests/browser/new case\twith space.spec.ts'
  project.edit(created)
  const changeSet = project.changes()
  expect(changeSet).toMatchObject({
    baseline: project.base, head: project.git('rev-parse', 'HEAD'),
    workingTree: { included: true, participated: true, staged: 1, unstaged: 1, untracked: 1 },
    changedPaths: [
      { path: favicon, statuses: [{ source: 'committed', status: 'M' }] },
      { path: recovery, statuses: [{ source: 'staged', status: 'M' }, { source: 'unstaged', status: 'M' }] },
      { path: created, statuses: [{ source: 'untracked', status: '??' }] },
    ],
  })
  expect(names(plan(project, [...cases, { title: 'new case', file: 'new case\twith space.spec.ts', tags: ['threads'] }]))).toEqual([
    'starts cleanly', 'badge event', 'recovers draft', 'remembers theme', 'new case',
  ])
})

test('compares an exact nonancestor baseline instead of using its merge base', () => {
  const project = repo()
  project.edit('README.md')
  project.git('add', '--', 'README.md')
  project.git('commit', '-qm', 'target')
  const target = project.git('rev-parse', 'HEAD')
  project.put('README.md')
  project.edit(favicon)
  project.git('add', '--', 'README.md', favicon)
  const diverged = project.git('commit-tree', project.git('write-tree'), '-p', project.base, '-m', 'alternate baseline')
  project.git('restore', '--source', target, '--staged', '--worktree', '--', 'README.md', favicon)
  expect(project.git('merge-base', diverged, target)).toBe(project.base)
  expect(project.changes(diverged)).toMatchObject({
    baseline: diverged, head: target, workingTree: { participated: false },
    changedPaths: expect.arrayContaining([{ path: favicon, statuses: [{ source: 'committed', status: 'M' }] }]),
  })
})

test('unions every case of a modified mixed spec regardless of tags', () => {
  const project = repo()
  project.edit(changedSpec)
  project.edit(favicon)
  const result = plan(project)
  expect(names(result)).toEqual(['starts cleanly', 'badge event', 'recovers draft', 'remembers theme'])
  expect(result.counts.groups).toEqual({ smoke: 1, 'area:notifications': 2, [`spec:${changedSpec}`]: 3 })
  expect(result.selected[1].reasons).toEqual(['area:notifications', `spec:${changedSpec}`])
})

test('takes both sides of an actual Git rename into account', () => {
  const project = repo()
  project.git('mv', '--', recovery, 'src/ui/favicon.ts')
  const result = plan(project)
  expect(names(result)).toEqual(['starts cleanly', 'badge event', 'recovers draft', 'remembers theme'])
  expect(result.changedPaths).toMatchObject([
    { path: 'src/ui/favicon.ts', statuses: [{ source: 'staged', status: 'R100', side: 'to', otherPath: recovery }] },
    { path: recovery, statuses: [{ source: 'staged', status: 'R100', side: 'from', otherPath: 'src/ui/favicon.ts' }] },
  ])
})

test.each(['deleted', 'renamed'])('falls back to full for a %s browser spec', mutation => {
  const project = repo()
  if (mutation === 'renamed') project.git('mv', '--', changedSpec, 'tests/browser/renamed.spec.ts')
  else rmSync(join(project.cwd, changedSpec))
  const result = plan(project, cases.filter(test => test.file !== 'mixed.spec.ts'))
  expect(result.mode).toBe('full')
  expect(result.fallbacks).toContainEqual({ path: changedSpec, reason: 'deleted or renamed browser spec' })
  expect(result.counts.uniquePlanned).toBe(cases.length - 3)
})

test.each([
  'src/state/app.ts', 'src/transport/websocket.ts', 'src/rpc/client.ts', 'src/protocol/generated/mvp.ts',
  'tests/fixtures/browser.ts', 'scripts/test-impact-map.mjs', 'tests/unit/test-impact.test.ts',
  'scripts/test-select.mjs', 'scripts/test-select-python.py', 'tests/unit/test-select.test.ts',
  'package-lock.json', 'playwright.config.ts', 'unknown-directory/example',
])('falls back visibly and selects the whole inventory for %s', path => {
  const project = repo()
  project.edit(path)
  const result = plan(project)
  expect(result.mode).toBe('full')
  expect(result.counts.uniquePlanned).toBe(cases.length)
  expect(result.fallbacks[0]).toMatchObject({ path, reason: path.startsWith('unknown') ? 'unmapped path' : expect.any(String) })
  expect(result.selected.every(test => test.reasons.includes('full'))).toBe(true)
})

function command(project: ReturnType<typeof repo>, args: string[], {
  discovered = cases as FixtureCase[], executed = cases as FixtureCase[], browserExit = 0, discoveryExit = 0,
  unitFailure = '', gitFailure = false, projects = [] as FixtureProject[],
} = {}) {
  let output = ''
  const calls: string[][] = []
  const run = (executable: string, argv: string[], options: { env: NodeJS.ProcessEnv }) => {
    if (executable === 'git') {
      if (gitFailure) return { status: 3, stderr: Buffer.from('fake Git failure') }
      return spawnSync(executable, argv, { ...options, env: gitEnv })
    }
    calls.push([executable, ...argv])
    if (argv.includes('--list') && discoveryExit) return { status: discoveryExit, stderr: Buffer.from('bad discovery') }
    const path = options.env.PLAYWRIGHT_JSON_OUTPUT_FILE
    if (path) {
      const samples = argv.includes('--list') ? discovered : executed
      writeFileSync(path, JSON.stringify(playwrightReport(project.cwd, samples, !argv.includes('--list'))))
    }
    if (options.env.CODEX_IMPACT_DISCOVERY_PROJECTS) {
      writeFileSync(options.env.CODEX_IMPACT_DISCOVERY_PROJECTS, JSON.stringify(projects))
    }
    if (argv.includes('--test-list')) calls.push(['test-list contents', readFileSync(argv.at(-1)!, 'utf8')])
    if (options.env.CODEX_IMPACT_SMOKE_SELECTION) {
      calls.push(['smoke identity contents', readFileSync(options.env.CODEX_IMPACT_SMOKE_SELECTION, 'utf8')])
    }
    return { status: argv.includes('test:browser') ? browserExit : unitFailure && [executable, ...argv].includes(unitFailure) ? 5 : 0 }
  }
  const code = runCommand([...args, '--json'], {
    cwd: project.cwd, env: gitEnv, run, stdout: { write: (line: string) => { output += line } },
  })
  return { code, report: JSON.parse(output), calls }
}

function pinnedCommand(project: ReturnType<typeof repo>, args: string[], env = gitEnv) {
  let output = ''
  const discoveries: string[][] = []
  const browserCalls: string[][] = []
  const run = (executable: string, argv: string[], options: SpawnSyncOptions) => {
    if (argv.includes('--list')) discoveries.push(argv)
    if (argv.includes('test:browser')) browserCalls.push(argv)
    return spawnSync(executable, argv, { ...options, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 })
  }
  const code = runCommand([...args, '--json'], {
    cwd: project.cwd, env, run, stdout: { write: (line: string) => { output += line } },
  })
  return { code, report: JSON.parse(output), discoveries, browserCalls, output }
}

function addPinnedConfig(project: ReturnType<typeof repo>, config: string) {
  const require = createRequire(import.meta.url)
  const cli = require.resolve('@playwright/test/cli')
  project.put('package.json', JSON.stringify({ private: true, scripts: { 'test:browser': `node "${cli}" test` } }))
  project.put('playwright.config.cjs', `module.exports = ${config}\n`)
  project.put('.gitignore', 'ignored/\ntest-results/\n')
  return require.resolve('@playwright/test')
}

test('reports a changed owning spec and plans full if a selected case is declared in a helper', () => {
  const project = repo()
  project.edit(changedSpec)
  const helper = { title: 'registered body', file: '../fixtures/registration.ts', owner: 'mixed.spec.ts', tags: ['workspace'] }
  const discovered = [...cases, helper]
  const impact = command(project, ['impact', '--base', project.base], { discovered })
  expect(impact.code).toBe(0)
  expect(impact.report).toMatchObject({
    mode: 'full', fallbacks: [{ path: changedSpec, declaration: helper.file, reason: expect.stringContaining('helper-defined case') }],
  })
  expect(impact.report.selected.find((item: {titlePath: string[]}) => item.titlePath[0] === helper.title)).toMatchObject({
    spec: changedSpec, reasons: [`spec:${changedSpec}`, 'full'],
  })
})

test('plans full for teardown-linked projects and leaves an independent project narrow', () => {
  const project = repo()
  project.edit(favicon)
  const projects = [
    { name: 'setup', dependencies: [], teardown: 'cleanup' },
    { name: 'cleanup', dependencies: [], teardown: null },
    { name: 'independent', dependencies: [], teardown: null },
  ]
  const sample = { title: 'badge', file: 'badge.spec.ts', tags: ['notifications'], project: 'setup' }
  const smoke = { ...cases[0], project: 'independent' }
  const affected = command(project, ['impact', '--base', project.base], { discovered: [smoke, sample], projects })
  expect(affected.code).toBe(0)
  expect(affected.report).toMatchObject({
    mode: 'full', fallbacks: [{ reason: expect.stringContaining('setup or teardown'), projects: [projects[0]] }],
  })
  const independent = command(project, ['impact', '--base', project.base], {
    discovered: [smoke, { ...sample, project: 'independent' }], projects,
  })
  expect(independent.code).toBe(0)
  expect(independent.report).toMatchObject({ mode: 'affected', fallbacks: [] })
})

test('pinned Playwright matches both helper owners, including the failure an owner edit must not omit', () => {
  const project = repo()
  const playwright = addPinnedConfig(project, "{ testDir: 'tests/browser', testMatch: /\\.spec\\.cjs$/, workers: 1 }")
  const owners = ['tests/browser/owner-a.spec.cjs', 'tests/browser/owner-b.spec.cjs']
  const helper = 'tests/fixtures/register.cjs'
  const markers = join(project.cwd, 'ignored/helper-markers.txt')
  project.put('ignored/helper-markers.txt', '')
  const env = { ...gitEnv, CODEX_IMPACT_FIXTURE_MARKERS: markers }
  project.put(helper, `
    const { appendFileSync } = require('node:fs')
    const { test, expect } = require(${JSON.stringify(playwright)})
    const mark = label => appendFileSync(process.env.CODEX_IMPACT_FIXTURE_MARKERS, label + '\\n')
    module.exports = (owner, succeeds) => {
      test('registered helper', { tag: '@history' }, () => { mark(owner + ' helper'); expect(succeeds).toBe(true) })
      test('registered smoke', { tag: ['@connection', '@smoke'] }, () => mark(owner + ' smoke'))
    }
  `)
  const source = (owner: string, succeeds: boolean) => `
    const { appendFileSync } = require('node:fs')
    const { test } = require(${JSON.stringify(playwright)})
    test('direct case', { tag: '@workspace' }, () => appendFileSync(process.env.CODEX_IMPACT_FIXTURE_MARKERS, '${owner} direct\\n'))
    require('../fixtures/register.cjs')('${owner}', ${succeeds})
  `
  project.put(owners[0], source('A', false))
  project.put(owners[1], source('B', true))
  project.git('add', '--', ...owners, helper, 'package.json', 'playwright.config.cjs', '.gitignore')
  project.git('commit', '-qm', 'pinned helper fixture')
  const base = project.git('rev-parse', 'HEAD')
  project.put(owners[0], source('A', false) + '\n// edit to the owning spec\n')

  const impact = pinnedCommand(project, ['impact', '--base', base], env)
  expect(impact.code, impact.output).toBe(0)
  expect(impact.discoveries).toHaveLength(1)
  expect(impact.browserCalls).toHaveLength(0)
  expect(impact.report).toMatchObject({
    mode: 'full', fallbacks: [{ path: owners[0], reason: expect.stringContaining('helper-defined case') }],
    counts: { uniquePlanned: 6 },
  })
  const affected = pinnedCommand(project, ['affected', '--base', base, '--workers=1', '--retries=0'], env)
  expect(affected.report.selected).toEqual(impact.report.selected)
  expect(affected.report.fallbacks).toEqual(impact.report.fallbacks)
  expect(affected.code, affected.output).toBe(1)
  expect(affected.discoveries).toHaveLength(1)
  expect(affected.browserCalls).toHaveLength(1)
  expect(affected.browserCalls[0]).not.toContain('--test-list')
  expect(affected.report.execution).toMatchObject({
    matchesPlan: true, observedCount: 6, exitCode: 1, outcomes: { expected: 5, unexpected: 1 },
  })
  expect(readFileSync(markers, 'utf8').trim().split('\n').sort()).toEqual(
    ['A direct', 'A helper', 'A smoke', 'B direct', 'B helper', 'B smoke'])
  writeFileSync(markers, '')
  const smoke = pinnedCommand(project, ['smoke'], env)
  expect(smoke.code, smoke.output).toBe(0)
  expect(smoke.discoveries).toHaveLength(1)
  expect(smoke.browserCalls).toHaveLength(1)
  expect(smoke.browserCalls[0]).toContain('--add-reporter')
  expect(smoke.browserCalls[0]).not.toContain('--test-list')
  expect(smoke.report.execution).toMatchObject({ matchesPlan: true, observedCount: 2 })
  expect(smoke.report.selected.map(({ spec, titlePath }: { spec: string, titlePath: string[] }) => [spec, titlePath]))
    .toEqual(owners.map(owner => [owner, ['registered smoke']]))
  expect(readFileSync(markers, 'utf8').trim().split('\n').sort()).toEqual(['A smoke', 'B smoke'])
}, 35_000)

test('pinned project setup and teardown run once in full fallback while independent selection stays narrow', () => {
  const project = repo()
  const playwright = addPinnedConfig(project, `{
    testDir: 'tests/browser', workers: 1, projects: [
      { name: 'setup', testMatch: 'setup.spec.cjs', default: false, teardown: 'cleanup' },
      { name: 'dependent', testMatch: 'dependent.spec.cjs', dependencies: ['setup'] },
      { name: 'cleanup', testMatch: 'cleanup.spec.cjs', default: false },
      { name: 'independent', testMatch: 'independent.spec.cjs' },
    ]
  }`)
  const markers = join(project.cwd, 'ignored/project-markers.txt')
  project.put('ignored/project-markers.txt', '')
  const env = { ...gitEnv, CODEX_IMPACT_FIXTURE_MARKERS: markers }
  const prefix = `
    const { test, expect } = require(${JSON.stringify(playwright)})
    const { readFileSync, appendFileSync } = require('node:fs')
    const file = process.env.CODEX_IMPACT_FIXTURE_MARKERS
    const mark = label => appendFileSync(file, label + '\\n')
  `
  const fixtures = [
    ['setup', "test('prepares state', { tag: '@workspace' }, () => mark('setup'))"],
    ['dependent', "test('uses setup state', { tag: '@notifications' }, () => { expect(readFileSync(file, 'utf8')).toContain('setup'); mark('dependent') })"],
    ['cleanup', "test('cleans up after the dependent case', { tag: '@workspace' }, () => { expect(readFileSync(file, 'utf8')).toContain('dependent'); mark('cleanup') })"],
    ['independent', `test('smoke', { tag: ['@connection', '@smoke'] }, () => mark('smoke'))
      test('writes a draft', { tag: '@composer' }, () => mark('draft'))`],
  ]
  const specs = fixtures.map(([name, code]) => {
    const path = `tests/browser/${name}.spec.cjs`
    project.put(path, prefix + code)
    return path
  })
  project.git('add', '--', ...specs, 'package.json', 'playwright.config.cjs', '.gitignore')
  project.git('commit', '-qm', 'pinned project fixture')
  const base = project.git('rev-parse', 'HEAD')
  project.edit(favicon)
  const impact = pinnedCommand(project, ['impact', '--base', base], env)
  expect(impact.code, impact.output).toBe(0)
  expect(impact.discoveries).toHaveLength(1)
  expect(impact.browserCalls).toHaveLength(0)
  expect(impact.report).toMatchObject({
    mode: 'full', fallbacks: [{ reason: expect.stringContaining('setup or teardown'),
      projects: [{ name: 'dependent', dependencies: ['setup'], teardown: null }] }],
    counts: { uniquePlanned: 5 },
  })
  const full = pinnedCommand(project, ['affected', '--base', base], env)
  expect(full.code, full.output).toBe(0)
  expect(full.report.selected).toEqual(impact.report.selected)
  expect(full.report.fallbacks).toEqual(impact.report.fallbacks)
  expect(full.discoveries).toHaveLength(1)
  expect(full.browserCalls).toHaveLength(1)
  expect(full.browserCalls[0]).not.toContain('--test-list')
  expect(full.report.execution).toMatchObject({ matchesPlan: true, observedCount: 5 })
  expect(readFileSync(markers, 'utf8').trim().split('\n').sort()).toEqual(['cleanup', 'dependent', 'draft', 'setup', 'smoke'])

  writeFileSync(markers, '')
  project.put(favicon)
  project.edit(recovery)
  const narrow = pinnedCommand(project, ['affected', '--base', base], env)
  expect(narrow.code, narrow.output).toBe(0)
  expect(narrow.discoveries).toHaveLength(1)
  expect(narrow.browserCalls).toHaveLength(1)
  expect(narrow.browserCalls[0], narrow.output).toContain('--test-list')
  expect(narrow.report).toMatchObject({ mode: 'affected', fallbacks: [], execution: { matchesPlan: true, observedCount: 2 } })
  expect(readFileSync(markers, 'utf8').trim().split('\n').sort()).toEqual(['draft', 'smoke'])

  writeFileSync(markers, '')
  project.put(specs[0], prefix + "test('prepares state', { tag: ['@workspace', '@smoke'] }, () => mark('setup'))")
  const smoke = pinnedCommand(project, ['smoke'], env)
  expect(smoke.code, smoke.output).toBe(0)
  expect(smoke.discoveries).toHaveLength(1)
  expect(smoke.browserCalls).toHaveLength(1)
  expect(smoke.browserCalls[0]).toContain('--no-deps')
  expect(smoke.report).toMatchObject({ mode: 'smoke', fallbacks: [], execution: { matchesPlan: true, observedCount: 2 } })
  expect(readFileSync(markers, 'utf8').trim().split('\n').sort()).toEqual(['setup', 'smoke'])
}, 35_000)

test('rejects omitted and invalid baselines and a Git failure before running discovery', () => {
  const project = repo()
  for (const mode of ['impact', 'affected', 'partial']) {
    const missing = command(project, [mode])
    expect(missing.code).not.toBe(0)
    expect(missing.report.error).toContain('--base')
    expect(missing.calls).toEqual([])
  }
  expect(command(project, ['impact', '--base', 'imaginary-ref']).report.error).toContain('imaginary-ref')
  const failed = command(project, ['impact', '--base', project.base], { gitFailure: true })
  expect(failed.code).not.toBe(0)
  expect(failed.report.error).toContain('fake Git failure')
  expect(failed.calls).toEqual([])
})

test('discovery-only commands fail on discovery errors, empty inventories, invalid classification and empty smoke', () => {
  const project = repo()
  const args = ['impact', '--base', project.base]
  const valid = command(project, args)
  expect(valid.calls).toHaveLength(1)
  expect(valid.calls[0]).toContain('--list')
  expect(valid.report.selected).toHaveLength(1)
  const noSmoke = cases.slice(1)
  const unclassified = [...cases, { title: 'no functional area', file: 'fixture.spec.ts', tags: ['mobile'] }]
  const failed = command(project, args, { discoveryExit: 12 })
  expect(failed.code).toBe(12)
  for (const [inventory, text] of [[[], 'No Playwright tests'], [noSmoke, '@smoke'], [unclassified, 'no functional area']] as const) {
    const result = command(project, args, { discovered: [...inventory] })
    expect(result.code).not.toBe(0)
    expect(result.report.error).toContain(text)
  }
})

test.each([
  { tag: '@history', error: 'Missing recognized functional tags', validSmoke: true },
  { tag: '@smoke', error: 'The @smoke inventory is empty', validSmoke: false },
])('reports malformed reporter tag $tag and stops before any browser run', ({ tag, error, validSmoke }) => {
  const project = repo()
  const sample = { title: 'malformed tag', file: 'malformed.spec.ts', tags: validSmoke ? [tag] : ['history', tag] }
  const discovered = [...(validSmoke ? cases : cases.slice(1)), sample]
  for (const mode of ['impact', 'affected']) {
    const result = command(project, [mode, '--base', project.base], { discovered })
    expect(result.code).toBe(1)
    expect(result.report.error).toContain(error)
    expect(result.calls).toHaveLength(1)
    expect(result.calls[0]).toContain('--list')
    expect(result.report.stages).toEqual([])
  }
})

test('executes the exact list in one browser invocation and verifies identities and outcomes', () => {
  const project = repo()
  project.edit(favicon)
  const outcome = command(project, ['affected', '--base', project.base, '--workers=1', '--retries=0'],
    { executed: [cases[0], cases[1], cases[3]] })
  expect(outcome.code).toBe(0)
  expect(outcome.calls).toHaveLength(3) // Discovery process, browser process, captured list.
  expect(outcome.calls[1]).toEqual(expect.arrayContaining(['--workers=1', '--retries=0', '--test-list']))
  expect(outcome.calls[2][1].trim().split('\n')).toEqual([
    '[] › startup.spec.ts › direct › starts cleanly',
    '[] › mixed.spec.ts › badge event',
    '[] › mixed.spec.ts › remembers theme',
  ])
  expect(outcome.report.execution).toMatchObject({
    matchesPlan: true, observedCount: 3, outcomes: { expected: 3, skipped: 0, unexpected: 0, flaky: 0 },
  })
  expect(outcome.report.elapsedMs).toBeGreaterThanOrEqual(outcome.report.execution.elapsedMs)
})

test.each([
  { title: 'opens › literal separator', file: 'mixed.spec.ts' },
  { title: 'opens a file', file: 'name\nwith newline.spec.ts' },
  { title: ' title with leading space', file: 'mixed.spec.ts' },
  { title: 'file with coordinates', file: 'mixed.spec.ts:12:' },
])('plans full coverage before executing an unrepresentable test list entry $title', ({ title, file }) => {
  const project = repo()
  project.edit(favicon)
  const discovered = [...cases, { title, file, tags: ['notifications'] }]
  const inspection = command(project, ['impact', '--base', project.base], { discovered })
  expect(inspection.code).toBe(0)
  expect(inspection.calls).toHaveLength(1)
  expect(inspection.report).toMatchObject({
    mode: 'full', counts: { uniquePlanned: discovered.length },
    fallbacks: [{ path: `tests/browser/${file}`, reason: expect.stringContaining('cannot represent'),
      test: { project: '', spec: `tests/browser/${file}`, titlePath: [title] } }],
  })
  const run = command(project, ['affected', '--base', project.base], { discovered, executed: discovered })
  expect(run.code).toBe(0)
  expect(run.calls.filter(args => args.includes('test:browser'))).toHaveLength(1)
  expect(run.calls.flat()).not.toContain('--test-list')
  expect(run.report.selected).toEqual(inspection.report.selected)
  expect(run.report.execution.matchesPlan).toBe(true)
})

test('falls back for a prefix collision within the same project and file', () => {
  const project = repo()
  project.edit(favicon)
  const prefix = { title: 'profile', file: 'mixed.spec.ts', tags: ['notifications'], project: 'chrome' }
  const descendant = { title: 'opens', suite: 'profile', file: 'mixed.spec.ts', tags: ['threads'], project: 'chrome' }
  const discovered = [...cases, prefix, descendant]
  const inspection = command(project, ['impact', '--base', project.base], { discovered })
  expect(inspection.report).toMatchObject({
    mode: 'full', reason: expect.stringContaining('--test-list'),
    fallbacks: [{ path: changedSpec, reason: expect.stringContaining('title prefix'),
      test: { project: 'chrome', titlePath: ['profile'] },
      unselectedTest: { project: 'chrome', titlePath: ['profile', 'opens'] } }],
  })
  const run = command(project, ['affected', '--base', project.base], { discovered, executed: discovered })
  expect(run.code).toBe(0)
  expect(run.calls.flat()).not.toContain('--test-list')
  expect(run.calls.filter(args => args.includes('test:browser'))).toHaveLength(1)
  expect(run.report.execution.matchesPlan).toBe(true)
})

test('keeps a prefix selection narrow if all matching descendants are already selected', () => {
  const project = repo()
  project.edit(favicon)
  const prefix = { title: 'profile', file: 'mixed.spec.ts', tags: ['notifications'], project: 'chrome' }
  const descendant = { ...prefix, title: 'opens > account', suite: 'profile' }
  const discovered = [...cases, prefix, descendant,
    { ...descendant, project: 'other', tags: ['threads'] },
    { ...descendant, file: 'another.spec.ts', tags: ['threads'] },
    { title: 'unselected › title', file: 'mixed.spec.ts', tags: ['threads'] },
  ]
  const result = command(project, ['affected', '--base', project.base],
    { discovered, executed: [cases[0], cases[1], cases[3], prefix, descendant] })
  expect(result.code).toBe(0)
  expect(result.report).toMatchObject({ mode: 'affected', fallbacks: [], counts: { uniquePlanned: 5 } })
  expect(result.calls[1]).toContain('--test-list')
  expect(result.calls[2][1]).toContain('[chrome] › mixed.spec.ts › profile › opens > account')
})

test('dedicated smoke uses exact list entries even when a file and project contain @smoke', () => {
  const project = repo()
  const smoke = { ...cases[0], file: 'literal @smoke filename.spec.ts', project: 'literal @smoke project' }
  const peer = { ...smoke, title: 'not smoke', tags: ['connection', '@smoke'] }
  const result = command(project, ['smoke'], { discovered: [smoke, peer], executed: [smoke] })
  expect(result.code).toBe(0)
  expect(result.report).toMatchObject({ mode: 'smoke', fallbacks: [], counts: { uniquePlanned: 1 } })
  expect(result.calls[1]).toContain('--test-list')
  expect(result.calls[1]).toContain('--add-reporter')
  expect(result.calls[1]).not.toContain('--grep')
  expect(result.calls[2][1]).toBe('[literal @smoke project] › literal @smoke filename.spec.ts › direct › starts cleanly\n')
})

test.each([
  { title: 'smoke › literal separator', file: 'mixed.spec.ts', unselected: null, issue: 'cannot represent' },
  { title: 'smoke', file: 'name\nwith newline.spec.ts', unselected: null, issue: 'cannot represent' },
  { title: 'profile', file: 'mixed.spec.ts', unselected: { title: 'opens', suite: 'profile' }, issue: 'title prefix' },
])('dedicated smoke uses exact runner identities if an entry is ambiguous ($issue, $title)', ({ title, file, unselected, issue }) => {
  const project = repo()
  const smoke = { title, file, tags: ['history', 'smoke'] }
  const peer = { title: 'non-smoke peer', file, tags: ['threads'], ...unselected }
  const result = command(project, ['smoke'], { discovered: [smoke, peer], executed: [smoke] })
  expect(result.code).toBe(0)
  expect(result.report).toMatchObject({
    mode: 'smoke', fallbacks: [], smokeIdentityFilter: { reason: expect.stringContaining(issue) },
    counts: { uniquePlanned: 1 }, execution: { matchesPlan: true },
  })
  expect(result.calls.filter(args => args.includes('test:browser'))).toHaveLength(1)
  expect(result.calls[1]).toContain('--add-reporter')
  expect(result.calls[1]).not.toContain('--test-list')
  expect(result.calls[1]).not.toContain('--grep')
  expect(JSON.parse(result.calls[2][1]).map((key: string) => JSON.parse(key))).toEqual([
    { project: '', spec: `tests/browser/${file}`, titlePath: [title] },
  ])
})

test.each([false, true])('pinned Playwright runs only genuine smoke and isolates existing state with exceptional identities=%s', exceptional => {
  const project = repo()
  const require = createRequire(import.meta.url)
  const cli = require.resolve('@playwright/test/cli')
  const playwright = require.resolve('@playwright/test')
  const fixture = 'tests/browser/literal @smoke filename.spec.cjs'
  const dependency = 'tests/browser/setup.spec.cjs'
  const defaultState = 'test-results/.last-run.json'
  const externalState = join(project.cwd, 'external-last-run.json')
  const markers = join(project.cwd, 'case-markers.txt')
  const caseCode = `
    const { appendFileSync } = require('node:fs')
    const { test } = require(${JSON.stringify(playwright)})
    const mark = label => ({}, testInfo) => appendFileSync(process.env.CODEX_IMPACT_FIXTURE_MARKERS, testInfo.project.name + ':' + label + '\\n')
  `
  const edgeCases = exceptional ? `
    test('smoke › title', { tag: ['@history', '@smoke'] }, mark('separator'))
    test('profile', { tag: ['@history', '@smoke'] }, mark('profile'))
    test.describe('profile', () => test('opens', { tag: '@threads' }, mark('unselected descendant')))
  ` : ''
  project.put(fixture, `${caseCode}
    test('genuine smoke', { tag: ['@history', '@smoke'] }, mark('ordinary'))
    test('misspelled smoke', { tag: ['@history', '@@smoke'] }, mark('fake smoke'))
    test('recognizable file and project labels are not tags', { tag: '@history' }, mark('unselected peer'))
    ${edgeCases}
  `)
  const newlineFixture = exceptional && process.platform !== 'win32'
  if (newlineFixture) {
    project.put('tests/browser/literal\nnewline.spec.cjs', `${caseCode}
      test('smoke in a line-breaking path', { tag: ['@threads', '@smoke'] }, mark('newline'))
      test('unselected newline peer', { tag: '@threads' }, mark('newline peer'))
    `)
  }
  project.put(dependency, `${caseCode}
    test('unselected setup project', { tag: '@history' }, mark('dependency'))
  `)
  const titleProject = 'named @smoke project'
  const otherProject = 'second project'
  project.put('playwright.config.cjs', `module.exports = {
    testDir: 'tests/browser', workers: 1,
    projects: [
      { name: 'setup', testMatch: /setup\\.spec\\.cjs$/ },
      { name: ${JSON.stringify(titleProject)}, testMatch: /literal[\\s\\S]*\\.spec\\.cjs$/, dependencies: ['setup'] },
      { name: ${JSON.stringify(otherProject)}, testMatch: /literal[\\s\\S]*\\.spec\\.cjs$/ }
    ]
  }\n`)
  project.put('package.json', JSON.stringify({ private: true, scripts: { 'test:browser': `node "${cli}" test` } }))
  project.put(defaultState, 'default state sentinel')
  project.put('external-last-run.json', 'external state sentinel')
  project.put('test-results/unrelated.txt', 'artifact sentinel')

  let output = ''
  const browserCalls: string[][] = []
  const runner = (executable: string, argv: string[], options: SpawnSyncOptions) => {
    if (argv.includes('test:browser')) browserCalls.push(argv)
    return spawnSync(executable, argv, { ...options, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 })
  }
  const code = runCommand(['smoke', '--workers=1', '--retries=0', '--json'], {
    cwd: project.cwd,
    env: { ...gitEnv, CODEX_IMPACT_FIXTURE_MARKERS: markers, PLAYWRIGHT_LAST_RUN_OUTPUT_FILE: externalState },
    run: runner, stdout: { write: (line: string) => { output += line } },
  })
  expect(code, output).toBe(0)
  const report = JSON.parse(output)
  const caseLabels = ['ordinary', ...(exceptional ? ['separator', 'profile'] : []), ...(newlineFixture ? ['newline'] : [])]
  expect(report).toMatchObject({
    mode: 'smoke', fallbacks: [], counts: { uniquePlanned: caseLabels.length * 2 },
    execution: { matchesPlan: true, outcomes: { expected: caseLabels.length * 2 } },
  })
  expect(browserCalls).toHaveLength(1)
  expect(browserCalls[0]).toContain('--add-reporter')
  expect(browserCalls[0].includes('--test-list')).toBe(!exceptional)
  expect(browserCalls[0]).not.toContain('--grep')
  expect(readFileSync(markers, 'utf8').trim().split('\n').sort())
    .toEqual([titleProject, otherProject].flatMap(name => caseLabels.map(label => `${name}:${label}`)).sort())
  expect(readFileSync(join(project.cwd, defaultState), 'utf8')).toBe('default state sentinel')
  expect(readFileSync(externalState, 'utf8')).toBe('external state sentinel')
  expect(readFileSync(join(project.cwd, 'test-results/unrelated.txt'), 'utf8')).toBe('artifact sentinel')
}, 35_000)

test('detects a same-count substitution, a missing attempt, and an unsuccessful runner exit', () => {
  const project = repo()
  project.edit(favicon)
  const args = ['affected', '--base', project.base]
  const substitution = command(project, args, { executed: [cases[0], cases[1], cases[2]] })
  expect(substitution.code).not.toBe(0)
  expect(substitution.report.execution).toMatchObject({
    matchesPlan: false, observedCount: 3,
    missing: [{ titlePath: ['remembers theme'] }], extra: [{ titlePath: ['recovers draft'] }],
  })
  const noAttempt = command(project, args, { executed: [cases[0], cases[1], { ...cases[3], noAttempt: true }] })
  expect(noAttempt.code).not.toBe(0)
  expect(noAttempt.report.execution.notRun[0].titlePath).toEqual(['remembers theme'])
  const runnerFailed = command(project, args, { executed: [cases[0], cases[1], cases[3]], browserExit: 7 })
  expect(runnerFailed.code).toBe(7)
  expect(runnerFailed.report.execution.exitCode).toBe(7)
  const deliberateSkip = command(project, args, {
    executed: [cases[0], cases[1], { ...cases[3], noAttempt: true, intentionalSkip: true }],
  })
  expect(deliberateSkip.code).toBe(0)
  expect(deliberateSkip.report.execution.outcomes).toMatchObject({ expected: 2, skipped: 1 })
})

test('full fallback is unfiltered and partial and full verification run their stages in order', () => {
  const project = repo()
  project.edit('src/state/app.ts')
  const result = command(project, ['partial', '--base', project.base])
  expect(result.code).toBe(0)
  expect(result.report.stages.map((stage: { name: string }) => stage.name)).toEqual(['typecheck', 'vitest', 'python', 'browser'])
  expect(result.calls.filter(call => call.includes('test:browser'))).toHaveLength(1)
  expect(result.calls.flat()).not.toContain('--test-list')
  expect(result.report.execution.matchesPlan).toBe(true)
  const full = command(project, ['full'])
  expect(full.code).toBe(0)
  expect(full.report.stages.map((stage: { name: string }) => stage.name)).toEqual(['vitest', 'python', 'browser'])
  const verify = command(project, ['verify-full'])
  expect(verify.code).toBe(0)
  expect(verify.report.stages.map((stage: { name: string }) => stage.name)).toEqual(['typecheck', 'vitest', 'python', 'browser', 'build'])
  const failed = command(project, ['partial', '--base', project.base], { unitFailure: 'python3' })
  expect(failed.code).toBe(5)
  expect(failed.calls.flat()).not.toContain('test:browser')
})
