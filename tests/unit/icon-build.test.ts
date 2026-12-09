import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, relative } from 'node:path'
import { build } from 'vite'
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
    const unhashed = files.filter(file => !/^.+-[\w-]{8}(?:\.[^.]+)+$/.test(file.name))
      .map(file => relative(outDir, join(file.parentPath, file.name)))
    expect(unhashed).toEqual([])
  }

  if (!('output' in result)) throw new Error('Expected one production build output.')
  const output = result.output.filter(file => file.type === 'asset' && file.fileName.startsWith('icons/'))
  expect(output).toHaveLength(names.length)

  const text = result.output.filter(file => /\.(html|css|js)$/.test(file.fileName))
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
