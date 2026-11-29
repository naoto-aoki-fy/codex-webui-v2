declare module 'virtual:codex-zstd-binding' {
  export interface StreamBinding {
    transform(input: Uint8Array<ArrayBuffer>, output: (chunk: Uint8Array<ArrayBuffer>) => void): boolean
    flush(output: (chunk: Uint8Array<ArrayBuffer>) => void): boolean
    delete(): void
  }
  export interface Binding {
    ZstdCompressStreamBinding: new () => StreamBinding & { begin(level: number): boolean }
    ZstdDecompressStreamBinding: new () => StreamBinding & { begin(): boolean }
  }
  export default function initialize(options: {
    onRuntimeInitialized(this: Binding): void
    onAbort(): void
  }): void
}
