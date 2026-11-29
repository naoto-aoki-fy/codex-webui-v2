const bindingUrl = 'https://cdn.jsdelivr.net/npm/zstd-codec@0.1.5/lib/zstd-codec-binding-wasm.js'
const bindingIntegrity = 'sha384-psnnocI3lVcGJFT86nU/5SPKrPUaGFq1IX5tRxiZE9/z/WrAe/0sZwf88GTqL5ij'
const downloadTimeoutMs = 4_000

export interface StreamBinding {
  transform(input: Uint8Array<ArrayBuffer>, output: (chunk: Uint8Array<ArrayBuffer>) => void): boolean
  flush(output: (chunk: Uint8Array<ArrayBuffer>) => void): boolean
  delete(): void
}

interface Binding {
  ZstdCompressStreamBinding: new () => StreamBinding & { begin(level: number): boolean }
  ZstdDecompressStreamBinding: new () => StreamBinding & { begin(): boolean }
}

type Initialize = (options: {
  onRuntimeInitialized(this: Binding): void
  onAbort(): void
}) => void

export async function loadZstdBinding(): Promise<Binding> {
  const response = await fetch(bindingUrl, {
    integrity: bindingIntegrity,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    signal: AbortSignal.timeout(downloadTimeoutMs),
  })
  if (!response.ok) throw new Error('Could not download WebSocket compression.')
  const source = await response.text()
  const embeddedWasm = /(?<=data:application\/octet-stream;base64,)[\w+/=]+/
  const encodedWasm = source.match(embeddedWasm)?.[0]
  const commonJs = source.indexOf("if (typeof exports === 'object' && typeof module === 'object')")
  const instantiateHandler = '.then(receiver,function(reason){err("failed to asynchronously prepare wasm: "+reason);abort(reason)})'
  if (!encodedWasm || commonJs < 0 || !source.includes(instantiateHandler)) {
    throw new Error('Unexpected zstd-codec binding. Revalidate the streaming flush patch.')
  }

  // Fetch verifies the original binding before this patch. In 0.1.5, WASM
  // function 192 passes ZSTD_e_continue to function 191. Use ZSTD_e_flush
  // so the binding drains each block and preserves stream history.
  const wasm = atob(encodedWasm)
  const modeOffset = 0xaf1d
  if (wasm.charCodeAt(modeOffset) !== 0) throw new Error('Unexpected zstd-codec flush mode.')
  const patchedWasm = wasm.slice(0, modeOffset) + '\x01' + wasm.slice(modeOffset + 1)
  const glue = source.slice(0, commonJs)
    .replace(/ENVIRONMENT_HAS_NODE=typeof process=[^;]+/, 'ENVIRONMENT_HAS_NODE=false')
    // Forward exceptions from embind startup as well as WASM compilation.
    .replace(instantiateHandler, '.then(receiver).catch(Module["onAbort"])')
    .replace(embeddedWasm, btoa(patchedWasm))
  const initialize = new Function(`${glue}\nreturn Module`)() as Initialize
  return new Promise<Binding>((resolve, reject) => {
    initialize({
      onRuntimeInitialized() {
        const { ZstdCompressStreamBinding, ZstdDecompressStreamBinding } = this
        resolve({ ZstdCompressStreamBinding, ZstdDecompressStreamBinding })
      },
      onAbort() { reject(new Error('Could not load WebSocket compression.')) },
    })
  })
}
