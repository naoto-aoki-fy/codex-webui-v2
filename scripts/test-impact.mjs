import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { areas, classifyPath, functionalAreas, isBrowserSpec } from './test-impact-map.mjs'

const require = createRequire(import.meta.url)
const baseCommands = new Set(['impact', 'affected', 'partial'])
const commands = new Set([...baseCommands, 'smoke', 'full', 'verify-full'])
const identity = ({ project, spec, titlePath }) => ({ project, spec, titlePath })
export const identityKey = test => JSON.stringify(identity(test))
const posixPath = path => path.split(sep).join('/')
const display = test => [test.project && `[${test.project}]`, test.spec, ...test.titlePath].filter(Boolean).join(' › ')
const took = start => Math.round(performance.now() - start)

function parseArgs([command, ...args]) {
  if (!commands.has(command)) throw new Error('Use an npm test or verification command from docs/testing.md.')
  const options = { command, browserArgs: [] }
  const seen = new Set()
  while (args.length) {
    const [flag, inlineValue] = args.shift().split(/=(.*)/s, 2)
    if (seen.has(flag)) throw new Error(`Duplicate option ${flag}.`)
    seen.add(flag)
    if (flag === '--json' && inlineValue === undefined) continue
    if (flag === '--base' && baseCommands.has(command)) {
      const ref = inlineValue ?? args.shift()
      if (!ref || ref.startsWith('-')) throw new Error('--base requires an exact Git commit ref.')
      options.base = ref
      continue
    }
    if (command !== 'impact' && (flag === '--workers' || flag === '--retries')) {
      const value = inlineValue ?? args.shift()
      if (!/^\d+$/.test(value ?? '') || !Number.isSafeInteger(Number(value)) || (flag === '--workers' && Number(value) === 0)) {
        throw new Error(`${flag} requires ${flag === '--workers' ? 'a positive' : 'a nonnegative'} integer.`)
      }
      options.browserArgs.push(`${flag}=${value}`)
      continue
    }
    throw new Error(`Unsupported option ${flag} for ${command}.`)
  }
  if (baseCommands.has(command) && !options.base) throw new Error('Specify --base <ref> for an impact selection.')
  return options
}

function splitNul(output) {
  const parts = output.split('\0')
  if (parts.pop() !== '') throw new Error('Git returned unterminated path data.')
  return parts
}

export function gitChanges(cwd, ref, run = spawnSync, env = process.env) {
  const git = (args, description) => {
    const result = run('git', args, { cwd, env, maxBuffer: 16 * 1024 * 1024 })
    if (result.status !== 0) {
      const detail = String(result.error?.message ?? result.stderr ?? '').trim()
      throw new Error(`Git ${description} failed${detail ? `: ${detail}` : '.'}`)
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.stdout)
  }
  const resolveCommit = (value, name) => git(['rev-parse', '--verify', '--end-of-options', `${value}^{commit}`],
    `${name} resolution for ${JSON.stringify(value)}`).trim()
  const baseline = ref === undefined ? null : resolveCommit(ref, 'baseline')
  const head = resolveCommit('HEAD', 'revision')
  const changes = new Map()
  const counts = { committed: 0, staged: 0, unstaged: 0, untracked: 0 }
  const add = (path, detail) => {
    if (!path) throw new Error('Git returned an empty changed path.')
    if (!changes.has(path)) changes.set(path, { path, statuses: [] })
    changes.get(path).statuses.push(detail)
    counts[detail.source]++
  }
  if (baseline !== null) {
    const diff = ['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none']
    for (const [source, args] of [
      ['committed', [baseline, head]],
      ['staged', ['--cached', head]],
      ['unstaged', []],
    ]) {
      const fields = splitNul(git([...diff, ...args, '--'], `${source} path collection`))
      for (let i = 0; i < fields.length;) {
        const status = fields[i++]
        const path = fields[i++]
        if (!/^(?:[ADTUXB]|M\d{0,3}|[RC]\d{1,3})$/.test(status)) throw new Error(`Unexpected Git diff status ${status}.`)
        if (status.startsWith('R') || status.startsWith('C')) {
          const destination = fields[i++]
          if (status.startsWith('R')) add(path, { source, status, side: 'from', otherPath: destination })
          add(destination, { source, status, side: 'to', otherPath: path })
        } else add(path, { source, status })
      }
    }
    for (const path of splitNul(git(['ls-files', '--full-name', '--others', '--exclude-standard', '-z'],
      'untracked path collection'))) add(path, { source: 'untracked', status: '??' })
  }

  return {
    baselineRef: ref ?? null,
    baseline,
    head,
    workingTree: {
      included: baseline !== null,
      participated: Boolean(counts.staged || counts.unstaged || counts.untracked),
      staged: counts.staged,
      unstaged: counts.unstaged,
      untracked: counts.untracked,
    },
    changedPaths: [...changes.values()].sort((a, b) => a.path.localeCompare(b.path)),
  }
}

export function readPlaywrightInventory(report, cwd) {
  if (!isAbsolute(report?.config?.rootDir ?? '') || !Array.isArray(report.suites) || !Array.isArray(report.errors)) {
    throw new Error('Invalid Playwright JSON inventory.')
  }
  const tests = new Map()
  function visit(suite, parentTitles, path, ownerFile) {
    for (const spec of suite.specs ?? []) {
      const listFile = spec.file
      if (typeof listFile !== 'string' || !listFile || !Array.isArray(spec.tags) || !spec.tests?.length) {
        throw new Error('Invalid spec in Playwright JSON inventory.')
      }
      for (const result of spec.tests) {
        if (typeof result.projectName !== 'string' || typeof spec.title !== 'string') {
          throw new Error('Invalid case in Playwright JSON inventory.')
        }
        const test = {
          project: result.projectName, spec: path, titlePath: [...parentTitles, spec.title],
          // Playwright's JSON reporter already strips one leading '@'.
          ownerFile, listFile, tags: [...new Set(spec.tags)],
          result,
        }
        const key = identityKey(test)
        if (tests.has(key)) throw new Error(`Duplicate Playwright identity ${display(test)}.`)
        tests.set(key, test)
      }
    }
    for (const child of suite.suites ?? []) visit(child, child.title ? [...parentTitles, child.title] : parentTitles, path, ownerFile)
  }
  for (const suite of report.suites) {
    // The outer suite owns the case. A helper may supply its declaration location.
    const ownerFile = suite.file
    if (typeof ownerFile !== 'string' || !ownerFile) throw new Error('Missing owning spec in Playwright JSON inventory.')
    const path = posixPath(relative(cwd, resolve(report.config.rootDir, ownerFile)))
    if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) {
      throw new Error('Owning spec is outside the test repository.')
    }
    visit(suite, [], path, ownerFile)
  }
  return [...tests.values()]
}

const testListParts = test => [`[${test.project}]`, test.listFile, ...test.titlePath]

function isTestListLiteral(test) {
  // Playwright trims fields, splits on the literal separator and strips trailing file coordinates.
  return testListParts(test).every(part => part && part.trim() === part && !/[\r\n›]/.test(part))
    && !/:\d+(?::\d*)?$/.test(test.listFile)
}

function testListFallback(candidates) {
  const selected = new Map()
  for (const { test, reasons } of candidates) {
    if (!reasons.length) continue
    if (test.ownerFile !== test.listFile) {
      return {
        path: test.spec, reason: 'Playwright --test-list cannot address a helper-defined case through its owning spec',
        test: identity(test), declaration: test.listFile,
      }
    }
    if (!isTestListLiteral(test)) {
      return { path: test.spec, reason: 'Playwright --test-list cannot represent this identity literally', test: identity(test) }
    }
    selected.set(identityKey(test), test)
  }
  // A test-list title is a prefix match within its project and file, not an exact match.
  for (const { test, reasons } of candidates) {
    if (reasons.length) continue
    for (let length = 1; length < test.titlePath.length; length++) {
      const prefix = selected.get(identityKey({ ...test, titlePath: test.titlePath.slice(0, length) }))
      if (prefix) return {
        path: test.spec, reason: 'Playwright --test-list title prefix would include an unselected case',
        test: identity(prefix), unselectedTest: identity(test),
      }
    }
  }
}

export function browserSelectionIssue(selected, inventory, projects) {
  const selectedProjects = new Set(selected.map(test => test.project))
  const projectSetup = projects.filter(({ name, dependencies, teardown }) =>
    (dependencies.length || teardown) && [name, ...dependencies, teardown].some(project => selectedProjects.has(project)))
  if (projectSetup.length) {
    return { reason: 'selected Playwright projects share setup or teardown coverage', projects: projectSetup }
  }
  const keys = new Set(selected.map(identityKey))
  return testListFallback(inventory.map(test => ({ test, reasons: keys.has(identityKey(test)) ? ['selected'] : [] })))
}

export function planSelection(command, changedPaths, inventory, projects = []) {
  if (!inventory.length) throw new Error('No Playwright tests were discovered.')
  const unclassified = inventory.filter(test => !test.tags.some(tag => functionalAreas.includes(tag)))
  if (unclassified.length) throw new Error(`Missing recognized functional tags on ${unclassified.map(display).join('; ')}.`)
  if (!inventory.some(test => test.tags.includes('smoke'))) throw new Error('The @smoke inventory is empty.')

  const affected = new Map()
  const specPaths = new Set()
  const fallbacks = []
  const discoveredFiles = new Set(inventory.map(test => test.spec))
  const changes = changedPaths.map(change => {
    const path = change.path
    let inclusion
    if (isBrowserSpec(path)) {
      if (change.statuses.some(({ status }) => status === 'D' || status.startsWith('R'))) {
        inclusion = { kind: 'full', reason: 'deleted or renamed browser spec' }
      } else if (!discoveredFiles.has(path)) {
        inclusion = { kind: 'full', reason: 'changed browser spec missing from discovery' }
      } else {
        specPaths.add(path)
        inclusion = { kind: 'spec', reason: 'all discovered cases in the changed browser spec' }
      }
    } else {
      inclusion = classifyPath(path)
    }
    if (inclusion.kind === 'full') fallbacks.push({ path, reason: inclusion.reason })
    for (const tag of inclusion.areas ?? []) {
      if (!affected.has(tag)) affected.set(tag, [])
      affected.get(tag).push(path)
    }
    return { ...change, inclusion }
  })

  const candidates = inventory.map(test => {
    const reasons = []
    if (test.tags.includes('smoke')) reasons.push('smoke')
    for (const tag of test.tags) if (affected.has(tag)) reasons.push(`area:${tag}`)
    if (specPaths.has(test.spec)) reasons.push(`spec:${test.spec}`)
    return { test, reasons }
  })
  const explicitFull = command === 'full' || command === 'verify-full'
  const issue = !explicitFull && !fallbacks.length && (command === 'smoke'
    ? testListFallback(candidates)
    : browserSelectionIssue(candidates.filter(({ reasons }) => reasons.length).map(({ test }) => test), inventory, projects))
  const projectFallback = issue?.projects ? issue : undefined
  const listIssue = projectFallback ? undefined : issue
  if (projectFallback) fallbacks.push(projectFallback)
  const smokeIdentityFilter = command === 'smoke' && listIssue
  if (listIssue && !smokeIdentityFilter) fallbacks.push(listIssue)
  const mode = explicitFull || fallbacks.length ? 'full' : affected.size || specPaths.size ? 'affected' : 'smoke'
  const smokeReason = smokeIdentityFilter ? 'smoke requested, using exact runner identities' : 'smoke requested'
  const reason = command === 'smoke' ? smokeReason
    : explicitFull ? 'full verification requested'
      : listIssue ? 'the exact selection cannot be represented by Playwright --test-list'
        : projectFallback ? projectFallback.reason
          : fallbacks.length ? 'one or more changes require unfiltered browser coverage'
            : !changes.length ? 'no Git changes; smoke only'
              : mode === 'smoke' ? 'non-runtime changes only; smoke only' : 'affected groups plus smoke'
  const groups = new Map([['smoke', 0], ...[...affected.keys()].map(tag => [`area:${tag}`, 0]),
    ...[...specPaths].map(path => [`spec:${path}`, 0])])
  if (mode === 'full') groups.set('full', 0)
  const chosen = []
  for (const { test, reasons } of candidates) {
    if (mode === 'full') reasons.push('full')
    if (!reasons.length) continue
    for (const group of reasons) groups.set(group, groups.get(group) + 1)
    chosen.push({ ...identity(test), tags: test.tags.filter(tag => tag === 'smoke' || areas.includes(tag)), reasons })
  }
  if (!chosen.length) throw new Error('The selected Playwright inventory is empty.')
  return {
    mode, reason, changedPaths: changes, fallbacks,
    ...(smokeIdentityFilter ? { smokeIdentityFilter } : {}),
    affectedAreas: [...affected.entries()].map(([area, paths]) => ({ area, paths })),
    counts: { discovered: inventory.length, groups: Object.fromEntries(groups), uniquePlanned: chosen.length },
    selected: chosen,
  }
}

export function discoverBrowser(cwd, env, run, folder) {
  const discoveryFile = join(folder, 'discovery.json')
  const projectFile = join(folder, 'discovery-projects.json')
  const discoveryReporter = fileURLToPath(new URL('./test-impact-discovery-reporter.mjs', import.meta.url))
  const discovery = run(process.execPath, [
    require.resolve('@playwright/test/cli'), 'test', '--list', '--forbid-only', '--reporter=json', '--add-reporter', discoveryReporter,
  ], {
    cwd, env: { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: discoveryFile, CODEX_IMPACT_DISCOVERY_PROJECTS: projectFile },
    maxBuffer: 16 * 1024 * 1024,
  })
  if (discovery.status !== 0) {
    const detail = String(discovery.error?.message ?? discovery.stderr ?? '').trim() || String(discovery.stdout ?? '').trim()
    throw Object.assign(new Error(`Playwright discovery failed${detail ? `: ${detail}` : '.'}`), { exitCode: discovery.status ?? 1 })
  }
  const discoveryReport = JSON.parse(readFileSync(discoveryFile, 'utf8'))
  const inventory = readPlaywrightInventory(discoveryReport, cwd)
  if (discoveryReport.errors.length) throw new Error('Playwright discovery reported errors.')
  const projects = JSON.parse(readFileSync(projectFile, 'utf8'))
  if (!Array.isArray(projects) || projects.some(project => typeof project?.name !== 'string'
    || !Array.isArray(project.dependencies) || project.dependencies.some(name => typeof name !== 'string')
    || (project.teardown !== null && typeof project.teardown !== 'string'))) {
    throw new Error('Invalid Playwright discovery project metadata.')
  }
  return { inventory, projects }
}

export function makeTestList(selected, inventory) {
  const entries = new Map(inventory.map(test => [identityKey(test), test]))
  return selected.map(test => {
    const entry = entries.get(identityKey(test))
    if (!entry || entry.ownerFile !== entry.listFile || !isTestListLiteral(entry)) {
      throw new Error(`Playwright --test-list cannot represent ${display(test)}.`)
    }
    return testListParts(entry).join(' › ')
  }).join('\n') + '\n'
}

export function compareExecution(selected, observed) {
  const wanted = new Set(selected.map(identityKey))
  const observedKeys = new Set(observed.map(identityKey))
  const missing = selected.filter(test => !observedKeys.has(identityKey(test))).map(identity)
  const extra = observed.filter(test => !wanted.has(identityKey(test))).map(identity)
  const notRun = []
  const outcomes = { expected: 0, skipped: 0, unexpected: 0, flaky: 0 }
  for (const test of observed) {
    const { results, expectedStatus, status } = test.result
    if (!Array.isArray(results) || !Object.hasOwn(outcomes, status)) throw new Error('Invalid Playwright case outcome.')
    outcomes[status]++
    const attempted = results.some(result => result.workerIndex >= 0)
    if (!attempted && expectedStatus !== 'skipped') notRun.push(identity(test))
  }
  return {
    matchesPlan: !missing.length && !extra.length && !notRun.length,
    observedCount: observed.length, outcomes, missing, extra, notRun,
  }
}

function showPlan(log, report) {
  if (report.baseline) log(`Baseline ${report.baseline}  HEAD ${report.head}`)
  else log(`HEAD ${report.head} (no diff selection)`)
  const work = report.workingTree
  if (work.included) log(`Working tree paths: ${work.staged} staged, ${work.unstaged} unstaged, ${work.untracked} untracked.`)
  for (const change of report.changedPaths) {
    const statuses = change.statuses.map(({ source, status, side, otherPath }) =>
      `${source} ${status}${side ? ` ${side} ${JSON.stringify(otherPath)}` : ''}`).join(', ')
    log(`  ${JSON.stringify(change.path)} [${statuses}] — ${change.inclusion.areas?.join(', ') ?? change.inclusion.reason}`)
  }
  log(`Browser mode: ${report.mode} (${report.reason}).`)
  const details = report.smokeIdentityFilter ? [...report.fallbacks, report.smokeIdentityFilter] : report.fallbacks
  for (const { reason, test, unselectedTest, declaration, projects } of details) {
    if (test) {
      log(`  ${reason}: ${JSON.stringify(test)}${declaration ? ` declared at ${JSON.stringify(declaration)}` : ''}${unselectedTest ? ` also matches ${JSON.stringify(unselectedTest)}` : ''}`)
    } else if (projects) {
      for (const { name, dependencies, teardown } of projects) {
        log(`  Project ${JSON.stringify(name)}: dependencies ${JSON.stringify(dependencies)}, teardown ${JSON.stringify(teardown)}.`)
      }
    }
  }
  log(`Planned ${report.counts.uniquePlanned} / ${report.counts.discovered} unique cases.`)
  log(`Groups (overlap allowed): ${Object.entries(report.counts.groups).map(([group, count]) => `${group}=${count}`).join(', ')}.`)
  if (report.selected.length <= 20) for (const test of report.selected) log(`  ${display(test)}`)
  else log('Use --json for the exact selected case list.')
}

export function runCommand(args, {
  cwd = fileURLToPath(new URL('../', import.meta.url)), env = process.env, run = spawnSync,
  stdout = process.stdout, stderr = process.stderr,
} = {}) {
  const started = performance.now()
  const asJson = args.includes('--json')
  const log = message => stdout.write(`${message}\n`)
  const report = { command: args[0], stages: [] }
  const npmCommand = env.npm_execpath ? process.execPath : 'npm'
  const npmArgs = env.npm_execpath ? [env.npm_execpath] : []
  let folder
  let stageExit = 0
  let error
  try {
    const options = parseArgs(args)
    Object.assign(report, gitChanges(cwd, options.base, run, env))
    folder = mkdtempSync(join(tmpdir(), 'codex-test-impact-'))
    const { inventory, projects } = discoverBrowser(cwd, env, run, folder)
    Object.assign(report, planSelection(options.command, report.changedPaths, inventory, projects))
    if (!asJson) showPlan(log, report)

    function execute(name, executable, argv, commandEnv = env) {
      const start = performance.now()
      const child = run(executable, argv, { cwd, env: commandEnv, stdio: ['inherit', asJson ? 2 : 'inherit', 'inherit'] })
      const stage = { name, exitCode: child.status ?? 1, signal: child.signal ?? null, elapsedMs: took(start) }
      report.stages.push(stage)
      if (stage.exitCode) stageExit = stage.exitCode
      if (child.error) throw new Error(`Could not start ${name}: ${child.error.message}`)
      return stage
    }
    const npm = (name, script, argv = [], commandEnv = env) =>
      execute(name, npmCommand, [...npmArgs, '--silent', 'run', script, ...argv], commandEnv)
    const verify = options.command === 'partial' || options.command === 'verify-full'
    const units = verify || options.command === 'full'
    if (verify && npm('typecheck', 'typecheck').exitCode) throw new Error('Type checking failed.')
    if (units && npm('vitest', 'test').exitCode) throw new Error('Vitest failed.')
    if (units && execute('python', 'python3', ['-B', '-m', 'unittest', 'discover', '-s', 'tests/python']).exitCode) {
      throw new Error('Python unit tests failed.')
    }

    if (options.command !== 'impact') {
      const executionFile = join(folder, 'execution.json')
      const argv = ['--', '--reporter=dot,json', '--forbid-only', ...options.browserArgs]
      const runnerEnv = { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: executionFile }
      if (options.command === 'smoke') {
        // Playwright clears its output directory and writes last-run metadata, even for a filtered run.
        argv.push('--no-deps', '--output', join(folder, 'smoke-output'), '--last-failed-file', join(folder, 'smoke-last-run.json'))
        const smokeProjects = new Set(report.selected.map(test => test.project))
        // Discovery can include nondefault prerequisites. Let the exact filter reach an explicitly tagged case there.
        if (projects.some(({ dependencies, teardown }) => [...dependencies, teardown].some(name => smokeProjects.has(name)))) {
          argv.push('--project=*')
        }
        const selectionFile = join(folder, 'smoke-selection.json')
        writeFileSync(selectionFile, JSON.stringify(report.selected.map(identityKey)))
        runnerEnv.CODEX_IMPACT_SMOKE_SELECTION = selectionFile
        argv.push('--add-reporter', fileURLToPath(new URL('./test-impact-exact-reporter.mjs', import.meta.url)))
      }
      if (report.mode !== 'full' && !report.smokeIdentityFilter) {
        const list = join(folder, 'selected.txt')
        writeFileSync(list, makeTestList(report.selected, inventory))
        argv.push('--test-list', list)
      }
      const browser = npm('browser', 'test:browser', argv, runnerEnv)
      report.execution = { ...browser, matchesPlan: false }
      let runnerReport
      try {
        runnerReport = JSON.parse(readFileSync(executionFile, 'utf8'))
      } catch {
        throw new Error('Playwright did not produce a readable execution report.')
      }
      Object.assign(report.execution, compareExecution(report.selected, readPlaywrightInventory(runnerReport, cwd)), {
        workers: runnerReport.config.workers,
        retries: runnerReport.config.projects?.map(({ name, retries }) => ({ project: name, retries })),
      })
      if (!report.execution.matchesPlan) {
        const { missing, extra, notRun } = report.execution
        throw new Error(`Browser results did not match the plan (${missing.length} missing, ${extra.length} extra, ${notRun.length} not run).`)
      }
      if (browser.exitCode || runnerReport.errors.length || report.execution.outcomes.unexpected) {
        throw new Error('Playwright reported a failed browser run.')
      }
    }
    if (options.command === 'verify-full' && npm('build', 'build').exitCode) throw new Error('Production build failed.')
  } catch (failure) {
    stageExit ||= failure.exitCode ?? 0
    error = failure.message
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true })
  }
  report.exitCode = stageExit || (error ? 1 : 0)
  report.elapsedMs = took(started)
  if (error) report.error = error

  if (asJson) log(JSON.stringify(report))
  else {
    for (const stage of report.stages) log(`${stage.name}: exit ${stage.exitCode}, ${stage.elapsedMs} ms.`)
    if (report.execution?.outcomes) {
      log(`Browser outcomes: ${Object.entries(report.execution.outcomes).map(([key, value]) => `${key}=${value}`).join(', ')}.`)
      const { missing, extra, notRun } = report.execution
      for (const [label, cases] of [['Missing', missing], ['Extra', extra], ['Not run', notRun]]) {
        for (const test of cases) log(`  ${label}: ${display(test)}`)
      }
    }
    if (error) stderr.write(`${error}\n`)
    log(`Exit ${report.exitCode} after ${report.elapsedMs} ms.`)
  }
  return report.exitCode
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCommand(process.argv.slice(2))
}
