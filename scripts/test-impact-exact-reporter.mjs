import { readFileSync } from 'node:fs'
import { relative, sep } from 'node:path'
import { identityKey } from './test-impact.mjs'

// Check the scheduled identities before Playwright runs any case bodies.
export default class ExactIdentityReporter {
  printsToStdio() { return false }

  async preprocess({ suite, testRun }) {
    const manual = process.env.CODEX_BROWSER_EXACT_SELECTION
    const expected = new Set(JSON.parse(readFileSync(manual ?? process.env.CODEX_IMPACT_SMOKE_SELECTION, 'utf8')))
    if (!expected.size) throw new Error('The exact browser selection is empty.')
    const selected = new Set()
    const excluded = []
    for (const test of suite.allTests()) {
      const [, project, , ...titlePath] = test.titlePath()
      let owner = test.parent
      while (owner && owner.type !== 'file') owner = owner.parent
      if (!owner?.location) throw new Error('Missing owning spec during browser execution.')
      const spec = relative(process.cwd(), owner.location.file).split(sep).join('/')
      const key = identityKey({ project, spec, titlePath })
      if (!expected.has(key)) {
        excluded.push(test)
        continue
      }
      if ((!manual && !test.tags.includes('@smoke')) || selected.has(key)) {
        throw new Error(`The planned browser identity changed or is not unique: ${key}.`)
      }
      selected.add(key)
    }
    if (selected.size !== expected.size || (manual && excluded.length)) {
      throw new Error('Playwright scheduled different identities than requested.')
    }
    for (const test of excluded) testRun.exclude(test)
  }
}
