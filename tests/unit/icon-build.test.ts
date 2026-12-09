import { readdir, readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { build } from 'vite'
import { expect, test } from 'vitest'

test('the production build serves every icon at a referenced, content-hashed path', async () => {
  const icons = new URL('../../icons/', import.meta.url)
  const names = (await readdir(icons)).filter(name => /\.(svg|png)$/.test(name))
  expect(names.length).toBeGreaterThan(0)

  const result = await build({ logLevel: 'silent', build: { write: false } })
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
