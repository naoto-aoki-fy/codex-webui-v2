import { build, normalizePath } from 'vite'
import { expect, test } from 'vitest'

test('the production startup chunks are stable and preserve static and lazy boundaries', {
  timeout: 30_000,
}, async () => {
  async function buildChunks() {
    const result = await build({ logLevel: 'silent', build: { write: false } })
    if (!('output' in result)) throw new Error('Expected one production build output.')
    return result.output.filter(file => file.type === 'chunk')
  }

  const chunks = await buildChunks()
  const byFile = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
  const byName = new Map(chunks.map(chunk => [chunk.name, chunk]))
  const entry = chunks.find(chunk => chunk.isEntry)!
  expect(entry.name).toBe('index')

  function staticDependencies(file: string, visited = new Set<string>(), ancestors: string[] = []) {
    expect(ancestors, `static dependency cycle through ${file}`).not.toContain(file)
    if (visited.has(file)) return visited
    visited.add(file)
    const chunk = byFile.get(file)
    expect(chunk, file).toBeDefined()
    for (const dependency of chunk!.imports) staticDependencies(dependency, visited, [...ancestors, file])
    return visited
  }

  const startup = [...staticDependencies(entry.fileName)].map(file => byFile.get(file)!)
  const modulesByChunk = {
    index: 'src/ui/app.ts',
    base: 'src/transport/websocket.ts',
    api: 'src/codex/client.ts',
    files: 'src/workspace/filesystem.ts',
    state: 'src/state/app.ts',
    shared: 'src/ui/preview-controls.ts',
    controls: 'src/ui/threads.ts',
    timeline: 'src/ui/markdown.ts',
  }
  expect(startup.map(chunk => chunk.name).sort()).toEqual(Object.keys(modulesByChunk).sort())
  for (const chunk of startup) {
    expect(chunk.fileName).toMatch(new RegExp(`^assets/${chunk.name}-[\\w-]{8}\\.js$`))
    for (const [name, path] of Object.entries(modulesByChunk)) {
      expect(chunk.moduleIds.some(id => normalizePath(id).endsWith(`/${path}`)), `${chunk.name} / ${path}`)
        .toBe(chunk.name === name)
    }
  }

  const controls = byName.get('controls')!.fileName
  const timeline = byName.get('timeline')!.fileName
  const shared = byName.get('shared')!.fileName
  for (const [feature, sibling] of [[controls, timeline], [timeline, controls]]) {
    const dependencies = staticDependencies(feature)
    expect(dependencies).toContain(shared)
    expect(dependencies).not.toContain(sibling)
  }

  expect(entry.dynamicImports).toContain(byName.get('start')!.fileName)
  expect(byName.get('timeline')!.dynamicImports).toContain(byName.get('mathjax-loader')!.fileName)
  expect(byName.get('base')!.dynamicImports).toContainEqual(expect.stringMatching(/^\.\/zstd-[\w-]{8}\.js$/))
  expect(startup.flatMap(chunk => chunk.moduleIds).map(normalizePath)).not.toContainEqual(expect.stringMatching(
    /\/node_modules\/(?:marked|mermaid|mathjax)\/|\/src\/(?:demo\/|transport\/zstd\.ts$|ui\/mathjax-loader\.ts$)/,
  ))

  const emitted = (output: typeof chunks) => Object.fromEntries(output.map(chunk => [chunk.fileName, chunk.code]))
  expect(emitted(await buildChunks())).toEqual(emitted(chunks))
})
