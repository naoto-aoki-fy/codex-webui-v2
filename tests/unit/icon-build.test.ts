import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, relative } from 'node:path'
import { build, normalizePath } from 'vite'
import { expect, test } from 'vitest'

test('the production build caches only hashed asset and icon paths on Cloudflare Pages', async ({ onTestFinished }) => {
  const icons = new URL('../../icons/', import.meta.url)
  const names = (await readdir(icons)).filter(name => /\.(svg|png)$/.test(name))
  expect(names.length).toBeGreaterThan(0)

  const outDir = await mkdtemp(join(tmpdir(), 'codex-webui-build-'))
  onTestFinished(() => rm(outDir, { recursive: true, force: true }))
  const result = await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
  expect(await readFile(join(outDir, '_headers'), 'utf8')).toBe(
    '/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n\n' +
    '/icons/*\n  Cache-Control: public, max-age=31536000, immutable\n',
  )
  for (const directory of ['assets', 'icons']) {
    const entries = await readdir(join(outDir, directory), { recursive: true, withFileTypes: true })
    const files = entries.filter(entry => !entry.isDirectory())
    expect(files.length, directory).toBeGreaterThan(0)
    const unhashed = files.map(file => normalizePath(relative(outDir, join(file.parentPath, file.name))))
      .filter(path => !/^assets\/(?:mathjax-4\.1\.3|mermaid-12\.4\.1)-[0-9a-f]{16}\//.test(path)
        && !/^.+-[\w-]{8}(?:\.[^.]+)+$/.test(path))
    expect(unhashed).toEqual([])
  }

  if (!('output' in result)) throw new Error('Expected one production build output.')
  const output = result.output.filter(file => file.type === 'asset' && file.fileName.startsWith('icons/'))
  expect(output).toHaveLength(names.length)

  const text = result.output.filter(file => /\.(html|css|js)$/.test(file.fileName) && file.fileName.split('/').length <= 2)
    .map(file => file.type === 'chunk' ? file.code : String(file.source))
    .join('\n')
  for (const name of names) {
    const ext = extname(name)
    const stem = name.slice(0, -ext.length)
    const assets = output.filter(file => new RegExp(`^icons/${stem}-[\\w-]{8}\\${ext}$`).test(file.fileName))
    expect(assets, name).toHaveLength(1)
    const [asset] = assets
    expect(Buffer.from(asset.source)).toEqual(await readFile(new URL(name, icons)))
    expect(text).toContain(`./${asset.fileName}`)
    expect(text).not.toContain(`icons/${name}`)
  }
})

test('library directories hash every distributed path and byte and remain stable across builds', {
  timeout: 30_000,
}, async ({ onTestFinished }) => {
  const outDir = await mkdtemp(join(tmpdir(), 'codex-webui-library-build-'))
  onTestFinished(() => rm(outDir, { recursive: true, force: true }))
  const assets = join(outDir, 'assets')
  const libraries = async () => (await readdir(assets, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^(?:mermaid|mathjax)-/.test(entry.name))
    .map(entry => entry.name).sort()
  const buildSite = () => build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
  const packageRoot = new URL('../../node_modules/', import.meta.url)
  const fontRoot = new URL('@mathjax/mathjax-newcm-font/', packageRoot)
  const mathFiles = ['LICENSE', 'startup.js', 'core.js', 'input/tex-base.js', 'input/tex/extensions/ams.js',
    'input/tex/extensions/boldsymbol.js', 'input/tex/extensions/newcommand.js', 'output/chtml.js', 'ui/safe.js',
    'mathjax-newcm/chtml.js']
  for (const [directory, extension] of [['chtml/dynamic/', '.js'], ['chtml/woff2/', '.woff2']]) {
    const files = (await readdir(new URL(directory, fontRoot))).filter(file => file.endsWith(extension))
    expect(files.length).toBeGreaterThan(0)
    mathFiles.push(...files.map(file => `mathjax-newcm/${directory}${file}`))
  }

  await buildSite()
  const directories = await libraries()
  expect(directories).toEqual([expect.stringMatching(/^mathjax-4\.1\.3-[0-9a-f]{16}$/),
    expect.stringMatching(/^mermaid-12\.4\.1-[0-9a-f]{16}$/)])
  for (const [directory, name, expected] of [
    [directories[0], 'mathjax', mathFiles],
    [directories[1], 'mermaid', ['LICENSE', 'renderer.html']],
  ] as const) {
    const root = join(assets, directory)
    const files = (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter(file => file.isFile()).map(file => normalizePath(relative(root, join(file.parentPath, file.name)))).sort()
    expect(files).toEqual(expected.sort())
    const hash = createHash('sha256')
    for (const path of files) {
      const contents = await readFile(join(root, path))
      hash.update(`${path}\0${contents.length}\0`).update(contents)
    }
    expect(directory.endsWith('-' + hash.digest('hex').slice(0, 16))).toBe(true)
    expect(await readFile(join(root, 'LICENSE'))).toEqual(await readFile(new URL(`${name}/LICENSE`, packageRoot)))
  }
  await buildSite()
  expect(await libraries()).toEqual(directories)
})
