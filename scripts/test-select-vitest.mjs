import { relative, sep } from 'node:path'
import { createVitest } from 'vitest/node'

function identity(test, cwd) {
  const file = relative(cwd, test.module.moduleId).split(sep).join('/')
  const project = test.project.name
  return { key: JSON.stringify([project, file, test.id, test.fullName]), name: test.fullName, file, project }
}

export async function openVitest(cwd, output) {
  let failed = false
  const reporters = [{
    onUserConsoleLog(log) {
      (log.type === 'stderr' ? process.stderr : output).write(log.content)
    },
    onTestRunEnd(modules, errors, reason) {
      failed = reason !== 'passed'
      const log = error => console.error(error.stack ?? error.message ?? String(error))
      for (const module of modules) {
        for (const error of module.errors()) log(error)
        for (const test of module.children.allTests('failed')) {
          console.error(`${test.module.relativeModuleId} › ${test.fullName}`)
          for (const error of test.result().errors ?? []) log(error)
        }
      }
      for (const error of errors) log(error)
    },
  }]
  const runner = await createVitest({ root: cwd, watch: false, allowOnly: false, reporters },
    {}, { stdout: output, stderr: process.stderr })
  return {
    close: () => runner.close(),
    async discover() {
      // The runtime collector expands test.each and loops without invoking test bodies.
      const { testModules, unhandledErrors } = await runner.collect(['tests/unit'], { staticParse: false })
      const errors = [...unhandledErrors, ...testModules.flatMap(module => module.errors())]
      if (errors.length || testModules.some(module => module.state() === 'failed')) {
        throw new Error(`Vitest discovery failed.\n${errors.map(error => error.stack ?? String(error)).join('\n')}`)
      }
      return testModules.flatMap(module => [...module.children.allTests()].map(test => ({ ...identity(test, cwd), test })))
    },
    async execute(selected) {
      const groups = new Map()
      for (const { test } of selected) {
        if (!groups.has(test.module)) groups.set(test.module, [])
        groups.get(test.module).push(test)
      }
      const specs = [...groups.entries()].map(([module, tests]) => {
        const { project, moduleId, pool } = module.toTestSpecification()
        // IDs distinguish equal names, and literal full names guard against a changed ID's position.
        return project.createSpecification(moduleId, {
          testIds: tests.map(test => test.id), testNames: tests.map(test => test.fullName),
        }, pool)
      })
      await runner.standalone()
      const { testModules, unhandledErrors } = await runner.runTestSpecifications(specs)
      const wanted = new Set(selected.map(test => test.key))
      const results = new Map()
      for (const module of testModules) {
        for (const test of module.children.allTests()) {
          const { key } = identity(test, cwd)
          const { state } = test.result()
          // Vitest reports other cases in the same module as skips due to the filter.
          if (wanted.has(key) || state === 'passed' || state === 'failed') {
            if (results.has(key)) throw new Error('Vitest returned duplicate case results.')
            results.set(key, state === 'pending' ? 'not run' : state)
          }
        }
      }
      return {
        results,
        exitCode: failed || unhandledErrors.length || testModules.some(module => module.state() === 'failed') ? 1 : 0,
      }
    },
  }
}
