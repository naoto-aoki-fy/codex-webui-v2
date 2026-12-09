import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'

const require = createRequire(import.meta.url)
const selector = fileURLToPath(new URL('../../scripts/test-select.mjs', import.meta.url))
const vitest = fileURLToPath(import.meta.resolve('vitest'))
const playwright = require.resolve('@playwright/test')
const browserCli = require.resolve('@playwright/test/cli')
const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'codex-select-fixture-'))
  folders.push(cwd)
  const trace = join(cwd, 'trace')
  const jsMarker = "const mark = label => appendFileSync(process.env.SELECT_TRACE, label + '\\n')"
  const put = (name: string, body: string) => {
    const path = join(cwd, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
  }
  put('trace', '')
  put('package.json', JSON.stringify({
    type: 'module', private: true,
    scripts: {
      typecheck: 'node check.cjs typecheck',
      build: 'npm run typecheck && node check.cjs build',
      'test:browser': `node "${browserCli}" test`,
    },
  }))
  put('check.cjs', `const { appendFileSync } = require('node:fs'); ${jsMarker}; mark(process.argv[2])`)
  put('playwright.config.cjs', "module.exports = { testDir: 'tests/browser', workers: 1 }")
  put('tests/browser/fixture.spec.cjs', `
    const { appendFileSync } = require('node:fs')
    const { test, expect } = require(${JSON.stringify(playwright)})
    ${jsMarker}
    mark('collect browser')
    for (const mode of ['light', 'dark']) {
      test('history badge [' + mode + ']', { tag: ['@notifications', '@history'] }, () => mark(mode))
    }
    test('smoke only', { tag: ['@smoke', '@history'] }, () => mark('smoke'))
    test('unrequested smoke', { tag: ['@smoke', '@connection'] }, () => mark('unrequested smoke'))
    test('imprecise › title', { tag: '@workspace' }, () => mark('imprecise'))
    test('browser failure', { tag: '@protocol' }, () => expect(1).toBe(2))
  `)
  put('tests/unit/fixture.test.ts', `
    import { appendFileSync } from 'node:fs'
    import { test, expect } from ${JSON.stringify(vitest)}
    ${jsMarker}
    mark('collect vitest')
    test.each(['start', 'stop'])('command [%s]?', value => mark(value))
    test('duplicate title', () => mark('duplicate A'))
    test('duplicate title', () => mark('duplicate B'))
    test('unit failure', () => expect(1).toBe(2))
  `)
  put('tests/python/test_fixture.py', `
import os
import unittest

def mark(label):
    with open(os.environ["SELECT_TRACE"], "a") as trace:
        trace.write(label + "\\n")

mark("collect python")

class Fixture(unittest.TestCase):
    def test_first(self):
        mark("first")

    def test_second(self):
        mark("second")

    def test_failure(self):
        with self.subTest(value=1):
            self.assertEqual(1, 2)
        with self.subTest(value=2):
            self.assertEqual(2, 3)

    @unittest.skip("intentional")
    def test_skipped(self):
        mark("not reached")
`)
  function run(...args: string[]) {
    const invoke = 'const {runSelection} = await import(process.argv[2]); process.exitCode = await runSelection(process.argv.slice(3), process.cwd())'
    // These subprocesses are separate runners, not Vitest workers inherited from this test.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^VITEST(?:_|$)/.test(key)))
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', invoke, '--', 'fixture', selector, ...args, '--json'], {
      cwd, env: { ...env, SELECT_TRACE: trace }, encoding: 'utf8', timeout: 20_000,
    })
    expect(result.error).toBeUndefined()
    expect(result.stdout, result.stderr).not.toBe('')
    const report = JSON.parse(result.stdout)
    expect(result.status, result.stderr).toBe(report.exitCode)
    return report
  }
  const list = (runner: string, ...args: string[]) => {
    const report = run('--list', runner, ...args)
    expect(report.error).toBeUndefined()
    expect(report.stages).toEqual([])
    return report.cases as { id: string, name: string }[]
  }
  const marks = () => readFileSync(trace, 'utf8').split('\n').filter(Boolean)
  return { run, list, marks, clear: () => writeFileSync(trace, '') }
}

test('lists expanded selector cases without running test bodies or unrelated collectors', () => {
  const repo = fixture()
  expect(repo.run().usage).toContain('Usage')
  expect(repo.run('--list').browserTags).toContain('notifications')
  expect(repo.marks()).toEqual([])

  expect(repo.list('vitest', '--search', 'COMMAND').map(test => test.name)).toEqual(['command [start]?', 'command [stop]?'])
  expect(repo.marks()).toEqual(['collect vitest'])
  repo.clear()
  expect(repo.list('python', '--search', 'first')).toEqual([{ id: expect.stringMatching(/^python:/), name: 'test_fixture.Fixture.test_first' }])
  expect(repo.marks()).toEqual(['collect python'])
  repo.clear()
  expect(repo.list('browser', '--search', 'history badge').map(test => test.name)).toEqual(['history badge [light]', 'history badge [dark]'])
  expect(repo.marks()).toEqual(['collect browser'])
}, 45_000)

test('runs only the selected case for each runner and distinguishes parameter and name duplicates', () => {
  const repo = fixture()
  const [, unit] = repo.list('vitest', '--search', 'command')
  const [, duplicate] = repo.list('vitest', '--search', 'duplicate title')
  const [python] = repo.list('python', '--search', 'first')
  const [, browser] = repo.list('browser', '--search', 'history badge')
  for (const [chosen, body, collector] of [
    [unit, 'stop', 'vitest'], [duplicate, 'duplicate B', 'vitest'], [python, 'first', 'python'], [browser, 'dark', 'browser'],
  ] as const) {
    repo.clear()
    const report = repo.run('--case', chosen.id)
    expect(report.exitCode, report.error).toBe(0)
    expect(report.stages).toMatchObject([{ name: collector, planned: 1, passed: 1, failed: 0, skipped: 0, elapsedMs: expect.any(Number) }])
    expect(repo.marks().filter(mark => !mark.startsWith('collect'))).toEqual([body])
    expect(repo.marks().filter(mark => mark.startsWith('collect')).every(mark => mark === `collect ${collector}`)).toBe(true)
  }
}, 60_000)

test('unions overlapping tags and explicit IDs without adding smoke or repeating a case', () => {
  const repo = fixture()
  const [browser] = repo.list('browser', '--search', 'history badge')
  repo.clear()
  const report = repo.run('--stage', 'typecheck', '--stage=typecheck', '--tag', 'notifications', '--tag=@history',
    '--tag', 'notifications', '--case', browser.id, '--case', browser.id)
  expect(report.exitCode, report.error).toBe(0)
  expect(report.stages).toMatchObject([{ name: 'typecheck', passed: 1 }, { name: 'browser', planned: 3, passed: 3 }])
  expect(repo.marks().filter(mark => !mark.startsWith('collect')).sort()).toEqual(['dark', 'light', 'smoke', 'typecheck'])
}, 30_000)

test('an explicit whole browser stage covers cases without applying a narrower selector', () => {
  const repo = fixture()
  const [browser] = repo.list('browser', '--search', 'history badge')
  repo.clear()
  const report = repo.run('--stage', 'browser', '--tag', 'notifications', '--case', browser.id)
  expect(report.exitCode, report.error).toBe(1)
  expect(report.scope).toMatchObject([{ name: 'browser', full: true }])
  expect(report.stages).toMatchObject([{ name: 'browser', planned: 6, passed: 5, failed: 1, skipped: 0 }])
  expect(repo.marks().filter(mark => !mark.startsWith('collect')).sort())
    .toEqual(['dark', 'imprecise', 'light', 'smoke', 'unrequested smoke'])
}, 30_000)

test('rejects invalid, empty and imprecise selectors before running any requested stages', () => {
  const repo = fixture()
  const [valid] = repo.list('python', '--search', 'first')
  const [imprecise] = repo.list('browser', '--search', 'imprecise')
  repo.clear()
  const invalid = repo.run('--stage', 'typecheck', '--case', valid.id, '--case', 'python:00000000000000000000')
  expect(invalid).toMatchObject({ exitCode: 1, stages: [], error: expect.stringContaining('Unknown case ID') })
  expect(repo.marks()).toEqual(['collect python'])
  expect(repo.run('--tag', 'unknown', '--case', valid.id)).toMatchObject({ exitCode: 1, stages: [], error: expect.stringContaining('Unknown browser tag') })
  expect(repo.marks()).toEqual(['collect python'])
  expect(repo.run('--tag', 'notifications', '--tag', 'mobile')).toMatchObject({ exitCode: 1, stages: [], error: expect.stringContaining('No browser cases') })
  expect(repo.run('--stage', 'typecheck', '--case', imprecise.id)).toMatchObject({
    exitCode: 1, stages: [], error: expect.stringContaining('cannot represent this identity literally'),
  })
  expect(repo.marks().every(mark => mark.startsWith('collect'))).toBe(true)
}, 35_000)

test('propagates selected failures and counts skips and failing subtests once', () => {
  const repo = fixture()
  const [unit] = repo.list('vitest', '--search', 'failure')
  const [python] = repo.list('python', '--search', 'failure')
  const [skip] = repo.list('python', '--search', 'skipped')
  const [browser] = repo.list('browser', '--search', 'failure')
  repo.clear()
  const report = repo.run('--case', unit.id, '--case', python.id, '--case', skip.id, '--case', browser.id)
  expect(report.exitCode, report.error).toBe(1)
  expect(report.stages).toMatchObject([
    { name: 'vitest', exitCode: 1, planned: 1, failed: 1, skipped: 0 },
    { name: 'python', exitCode: 1, planned: 2, failed: 1, skipped: 1 },
    { name: 'browser', exitCode: 1, planned: 1, failed: 1, skipped: 0 },
  ])
  expect(repo.marks().every(mark => mark.startsWith('collect'))).toBe(true)
}, 45_000)

test('typecheck alone never collects and build covers a repeated typecheck stage', () => {
  const repo = fixture()
  expect(repo.run('--stage', 'typecheck').stages).toMatchObject([{ name: 'typecheck', passed: 1 }])
  expect(repo.marks()).toEqual(['typecheck'])
  repo.clear()
  expect(repo.run('--stage', 'typecheck', '--stage', 'build').stages).toMatchObject([{ name: 'build', passed: 1 }])
  expect(repo.marks()).toEqual(['typecheck', 'build'])
}, 20_000)
