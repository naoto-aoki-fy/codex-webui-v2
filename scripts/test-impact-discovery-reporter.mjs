import { writeFileSync } from 'node:fs'

// Playwright's built-in JSON report omits project dependencies and teardown.
export default class ImpactDiscoveryReporter {
  printsToStdio() { return false }

  onBegin(config) {
    const projects = config.projects.map(({ name, dependencies, teardown }) => ({
      name, dependencies, teardown: teardown ?? null,
    }))
    writeFileSync(process.env.CODEX_IMPACT_DISCOVERY_PROJECTS, JSON.stringify(projects))
  }
}
