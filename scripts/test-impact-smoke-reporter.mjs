import { readFileSync } from 'node:fs'
import { relative, sep } from 'node:path'
import { identityKey } from './test-impact.mjs'

// Playwright's reporter preprocessing hook can exclude tests before any case body runs.
export default class SmokeIdentityReporter {
  printsToStdio() { return false }

  async preprocess({ suite, testRun }) {
    const expected = new Set(JSON.parse(readFileSync(process.env.CODEX_IMPACT_SMOKE_SELECTION, 'utf8')))
    if (!expected.size) throw new Error('The exact smoke selection is empty.')
    const selected = new Set()
    const excluded = []
    for (const test of suite.allTests()) {
      const [, project, , ...titlePath] = test.titlePath()
      let owner = test.parent
      while (owner && owner.type !== 'file') owner = owner.parent
      if (!owner?.location) throw new Error('Missing owning spec during smoke execution.')
      const spec = relative(process.cwd(), owner.location.file).split(sep).join('/')
      const key = identityKey({ project, spec, titlePath })
      if (!expected.has(key)) {
        excluded.push(test)
        continue
      }
      if (!test.tags.includes('@smoke') || selected.has(key)) {
        throw new Error(`The exact smoke identity is no longer uniquely tagged: ${key}.`)
      }
      selected.add(key)
    }
    if (selected.size !== expected.size) throw new Error('Some planned smoke identities are missing before execution.')
    for (const test of excluded) testRun.exclude(test)
  }
}
