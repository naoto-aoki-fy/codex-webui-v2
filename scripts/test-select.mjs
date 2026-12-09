import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  browserSelectionIssue, compareExecution, discoverBrowser, identityKey, makeTestList, readPlaywrightInventory,
} from './test-impact.mjs'
import { areas } from './test-impact-map.mjs'

const stages = ['typecheck', 'vitest', 'python', 'browser', 'build']
const runners = ['vitest', 'python', 'browser']
const browserTags = [...areas, 'smoke']
const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const script = path => fileURLToPath(new URL(path, import.meta.url))
const milliseconds = start => Math.round(performance.now() - start)
const caseId = (runner, key) => `${runner}:${createHash('sha256').update(key).digest('hex').slice(0, 20)}`
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, value) => writeFileSync(path, JSON.stringify(value))
const usage = `Usage:
  npm run test:select -- --list [vitest|python|browser] [--search <text>]
  npm run test:select -- [--stage <stage>] [--tag <browser-tag>] [--case <ID>]

Repeat --stage, --tag or --case to combine selections. Use --json for a structured report.
Use npm run verify:full to verify everything.`

function parse(args) {
  const options = { stages: new Set(), tags: new Set(), ids: new Map() }
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s, 2)
    const value = () => {
      const next = inline ?? args[++i]
      if (!next || next.startsWith('--')) throw new Error(`${flag} requires a value.`)
      return next
    }
    if (flag === '--json' && inline === undefined) continue
    if (flag === '--list' && options.list === undefined) {
      options.list = inline !== undefined || (args[i + 1] && !args[i + 1].startsWith('--')) ? value() : true
      if (options.list !== true && !runners.includes(options.list)) throw new Error(`Unknown listing runner ${options.list}.`)
    } else if (flag === '--search' && options.search === undefined) {
      options.search = value().toLowerCase()
    } else if (flag === '--stage') {
      const stage = value()
      if (!stages.includes(stage)) throw new Error(`Unknown stage ${stage}.`)
      options.stages.add(stage)
    } else if (flag === '--tag') {
      const tag = value().replace(/^@/, '')
      if (!browserTags.includes(tag)) throw new Error(`Unknown browser tag ${tag}.`)
      options.tags.add(tag)
    } else if (flag === '--case') {
      const id = value()
      const runner = /^(vitest|python|browser):[a-f0-9]{20}$/.exec(id)?.[1]
      if (!runner) throw new Error(`Invalid case ID ${id}. Copy an ID from --list <runner>.`)
      options.ids.set(id, runner)
    } else {
      throw new Error(`Unexpected option ${args[i]}.`)
    }
  }
  const selecting = options.stages.size || options.tags.size || options.ids.size
  if (options.list && selecting) throw new Error('--list cannot be combined with execution options.')
  if (options.search !== undefined && (!options.list || options.list === true)) {
    throw new Error('--search requires --list <runner>.')
  }
  options.help = !options.list && !selecting
  return options
}

function counts(selected, results) {
  const totals = { passed: 0, failed: 0, skipped: 0, notRun: 0 }
  const pending = new Set(selected.map(test => test.key))
  for (const [key, outcome] of results) {
    if (!pending.delete(key)) throw new Error('Runner reported a case outside the planned scope.')
    if (outcome === 'not run') totals.notRun++
    else if (['passed', 'failed', 'skipped'].includes(outcome)) totals[outcome]++
    else throw new Error(`Unknown case outcome ${outcome}.`)
  }
  totals.notRun += pending.size
  return totals
}

export async function runSelection(args, cwd = projectRoot) {
  const started = performance.now()
  const json = args.includes('--json')
  const output = json ? process.stderr : process.stdout
  const report = { stages: [], exitCode: 0 }
  const inventories = new Map()
  let folder
  let vitest
  let browser

  function child(executable, argv, env = process.env, capture = false) {
    const result = spawnSync(executable, argv, {
      cwd, env, encoding: 'utf8',
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['inherit', json ? 2 : 'inherit', 'inherit'],
    })
    if (result.error) throw result.error
    return { ...result, exitCode: result.status ?? 1 }
  }
  function npm(target, argv = [], env) {
    const npmCli = process.env.npm_execpath
    return child(npmCli ? process.execPath : 'npm',
      [...(npmCli ? [npmCli] : []), '--silent', 'run', target, ...(argv.length ? ['--', ...argv] : [])], env)
  }
  const python = (argv, capture) => child('python3', ['-B', script('./test-select-python.py'), ...argv], process.env, capture)
  const scratch = () => folder ??= mkdtempSync(join(tmpdir(), 'codex-test-select-'))
  const files = name => join(scratch(), name)

  async function discover(runner) {
    let entries
    if (runner === 'vitest') {
      const { openVitest } = await import('./test-select-vitest.mjs')
      vitest = await openVitest(cwd, output)
      entries = await vitest.discover()
    } else if (runner === 'python') {
      const path = files('python-inventory.json')
      const result = python(['list', path], true)
      if (result.exitCode) throw new Error(`Unittest discovery failed.\n${(result.stderr || result.stdout).trim()}`)
      entries = read(path).map(key => ({ key, name: key }))
    } else {
      browser = discoverBrowser(cwd, process.env, spawnSync, scratch())
      entries = browser.inventory.map(test => ({
        key: identityKey(test), name: test.titlePath.join(' › '), file: test.spec, project: test.project,
        tags: test.tags.filter(tag => browserTags.includes(tag)), test,
      }))
    }
    const indexed = new Map()
    for (const entry of entries) {
      const id = caseId(runner, entry.key)
      if (indexed.has(id)) throw new Error(`Duplicate ${runner} case ID ${id}.`)
      indexed.set(id, { ...entry, id })
    }
    if (!indexed.size) throw new Error(`No ${runner} cases were discovered.`)
    inventories.set(runner, indexed)
  }

  async function execute(stage, selected, full) {
    if (stage === 'typecheck' || stage === 'build') {
      const { exitCode } = npm(stage)
      return { exitCode, passed: exitCode ? 0 : 1, failed: exitCode ? 1 : 0, skipped: 0, notRun: 0 }
    }
    if (stage === 'vitest') {
      const { results, exitCode } = await vitest.execute(selected)
      return { ...counts(selected, results), exitCode }
    }
    if (stage === 'python') {
      const output = files('python-results.json')
      const selection = files('python-selection.json')
      write(selection, selected.map(test => test.key))
      const { exitCode } = python(['run', output, selection])
      return { ...counts(selected, Object.entries(read(output))), exitCode }
    }

    const selectedTests = selected.map(entry => entry.test)
    const output = files('browser-results.json')
    const selection = files('browser-selection.json')
    write(selection, selected.map(entry => entry.key))
    const argv = [
      '--reporter=dot,json', '--forbid-only', '--output', files('browser-output'),
      '--last-failed-file', files('browser-last-run.json'),
      '--add-reporter', script('./test-impact-exact-reporter.mjs'),
    ]
    if (!full) {
      const list = files('browser-list.txt')
      writeFileSync(list, makeTestList(selectedTests, browser.inventory))
      argv.push('--test-list', list, '--no-deps')
    }
    const { exitCode } = npm('test:browser', argv, {
      ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: output, CODEX_BROWSER_EXACT_SELECTION: selection,
    })
    const results = read(output)
    const observed = readPlaywrightInventory(results, cwd)
    const comparison = compareExecution(selectedTests, observed)
    if (comparison.extra.length) throw new Error('Playwright reported cases outside the planned scope.')
    const notRun = new Set(comparison.notRun.map(identityKey))
    const outcomes = new Map(observed.map(test => {
      const key = identityKey(test)
      const status = test.result.status
      return [key, notRun.has(key) ? 'not run' : status === 'unexpected' ? 'failed' : status === 'skipped' ? 'skipped' : 'passed']
    }))
    return { ...counts(selected, outcomes), flaky: comparison.outcomes.flaky, exitCode: exitCode || Number(results.errors.length > 0) }
  }

  try {
    const options = parse(args)
    if (options.help || options.list === true) {
      Object.assign(report, { usage, availableStages: stages, browserTags })
      if (!json) {
        console.log(usage)
        console.log(`Stages: ${stages.join(', ')}\nBrowser tags: ${browserTags.join(', ')}`)
      }
      return 0
    }
    if (options.list) {
      await discover(options.list)
      const listed = [...inventories.get(options.list).values()]
        .filter(({ name }) => !options.search || name.toLowerCase().includes(options.search))
        .map(({ id, name, file, project, tags }) => ({ id, name, file, project, tags }))
      report.cases = listed
      if (!json) {
        for (const { id, name, file, project, tags } of listed) {
          console.log([id, project && `[${project}]`, file, JSON.stringify(name), tags?.map(tag => `@${tag}`).join(' ')]
            .filter(Boolean).join('  '))
        }
        console.log(`${listed.length} ${options.list} candidates. No tests run.`)
      }
      return 0
    }

    // Plan and validate the entire union before any stage can run.
    for (const runner of runners) {
      if (options.stages.has(runner) || [...options.ids.values()].includes(runner) || (runner === 'browser' && options.tags.size)) {
        await discover(runner)
      }
    }
    for (const [id, runner] of options.ids) {
      if (!inventories.get(runner).has(id)) throw new Error(`Unknown case ID ${id}. Refresh --list ${runner}.`)
    }
    const browserCases = [...(inventories.get('browser')?.values() ?? [])]
    for (const tag of options.tags) {
      if (!browserCases.some(test => test.tags.includes(tag))) throw new Error(`No browser cases match @${tag}.`)
    }
    const plan = stages.flatMap(name => {
      const full = options.stages.has(name)
      if (name === 'typecheck' && options.stages.has('build')) return []
      const selected = [...(inventories.get(name)?.values() ?? [])]
        .filter(test => full || options.ids.has(test.id) || test.tags?.some(tag => options.tags.has(tag)))
      return full || selected.length ? [{ name, full, selected }] : []
    })
    const browserPlan = plan.find(stage => stage.name === 'browser')
    if (browserPlan && !browserPlan.full) {
      const issue = browserSelectionIssue(browserPlan.selected.map(entry => entry.test), browser.inventory, browser.projects)
      if (issue) throw new Error(`Cannot run the exact browser selection: ${issue.reason}. ${JSON.stringify(issue.test ?? issue.projects)}`)
    }
    report.scope = plan.map(({ name, full, selected }) => ({ name, full, caseIds: selected.map(test => test.id) }))
    if (!json) {
      for (const { name, full, selected } of plan) {
        const scope = selected.length ? `${full ? 'all ' : ''}${selected.length} cases` : name === 'build' ? 'includes type checking' : 'type checking only'
        console.log(`Selected scope — ${name}: ${scope}`)
        if (!full) for (const test of selected) console.log(`  ${test.id}  ${JSON.stringify(test.name)}`)
      }
    }
    for (const { name, full, selected } of plan) {
      const planned = selected.length || 1
      const start = performance.now()
      let result
      try {
        result = await execute(name, selected, full)
        result.exitCode ||= Number(result.failed > 0 || result.notRun > 0)
      } catch (error) {
        result = { exitCode: 1, passed: 0, failed: 0, skipped: 0, notRun: planned, error: error.message }
      }
      const stage = { name, planned, ...result, elapsedMs: milliseconds(start) }
      report.stages.push(stage)
      report.exitCode ||= stage.exitCode
      if (!json) {
        if (stage.error) console.error(stage.error)
        console.log(`${name}: ${stage.passed} passed, ${stage.failed} failed, ${stage.skipped} skipped, ${stage.notRun} not run`
          + `${stage.flaky ? `, ${stage.flaky} flaky` : ''} · exit ${stage.exitCode} · ${stage.elapsedMs} ms`)
      }
    }
  } catch (error) {
    report.error = error.message
    report.exitCode = error.exitCode || 1
    if (!json) console.error(report.error)
  } finally {
    if (vitest) await vitest.close()
    if (folder) rmSync(folder, { recursive: true, force: true })
    report.elapsedMs = milliseconds(started)
    if (json) console.log(JSON.stringify(report))
    else if (report.scope || report.exitCode) console.log(`Selected verification exited ${report.exitCode} after ${report.elapsedMs} ms.`)
  }
  return report.exitCode
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runSelection(process.argv.slice(2))
}
