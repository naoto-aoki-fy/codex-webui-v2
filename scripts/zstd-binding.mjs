import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const moduleId = 'virtual:codex-zstd-binding'

export function codexZstdBinding() {
  return {
    name: 'codex-zstd-binding',
    resolveId(id) {
      if (id === moduleId) return '\0' + moduleId
    },
    async load(id) {
      if (id !== '\0' + moduleId) return
      const path = require.resolve('zstd-codec/lib/zstd-codec-binding-wasm.js')
      this.addWatchFile(path)
      const source = await readFile(path, 'utf8')
      const embeddedWasm = /(?<=data:application\/octet-stream;base64,)[\w+/=]+/
      const wasm = Buffer.from(source.match(embeddedWasm)?.[0] ?? '', 'base64')
      const digest = createHash('sha256').update(wasm).digest('hex')
      const commonJs = source.indexOf("if (typeof exports === 'object' && typeof module === 'object')")
      const instantiateHandler = '.then(receiver,function(reason){err("failed to asynchronously prepare wasm: "+reason);abort(reason)})'
      if (!source.includes(instantiateHandler)) throw new Error('Unexpected zstd-codec initialization handler.')
      if (digest !== 'ce4a3f31ddc32fd9c67574e3777a358d25ca4ec721b35e7be556b296af80c51d' || commonJs < 0) {
        throw new Error('Unexpected zstd-codec binding. Revalidate the streaming flush patch.')
      }

      // In zstd-codec 0.1.5, the binding's Compress calls ZSTD_compressStream
      // (WASM function 192). That wrapper passes i32.const 0 (ZSTD_e_continue)
      // to ZSTD_compressStream_generic (function 191). Use ZSTD_e_flush (1)
      // so the binding's flush drains the block while keeping stream history.
      // The binding feeds at most one 128 KiB block per call and provides
      // ZSTD_CStreamOutSize() bytes, enough for the flushed block and header.
      wasm[0xaf1d] = 1
      // Use the browser or shell path. The Node path assumes CommonJS and
      // installs process handlers even when the embedded WASM needs no I/O.
      const glue = source.slice(0, commonJs)
        .replace(/ENVIRONMENT_HAS_NODE=typeof process=[^;]+/, 'ENVIRONMENT_HAS_NODE=false')
        // Runtime startup can throw inside receiver (for example, embind
        // uses new Function under CSP). Forward both startup and compilation
        // failures to the caller's rejection handler.
        .replace(instantiateHandler, '.then(receiver).catch(Module["onAbort"])')
        .replace(embeddedWasm, wasm.toString('base64'))
      return 'const require = () => { throw new Error("Node APIs are unavailable in the zstd binding.") }\n' +
        glue + '\nexport default Module\n'
    },
  }
}
