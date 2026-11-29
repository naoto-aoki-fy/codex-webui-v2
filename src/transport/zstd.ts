import type { Binding, StreamBinding } from 'virtual:codex-zstd-binding'

const maxMessageBytes = 64 * 1024 * 1024
const maxBlockBytes = 128 * 1024
const frameMagic = 0xfd2fb528
const maxWindowDescriptor = (20 - 10) << 3 // 1 MiB
const encoder = new TextEncoder()

let binding: ReturnType<typeof loadBinding> | undefined

async function loadBinding() {
  const { default: initialize } = await import('virtual:codex-zstd-binding')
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

export async function createZstdStreams() {
  binding ??= loadBinding().catch(error => {
    binding = undefined
    throw error
  })
  const { ZstdCompressStreamBinding, ZstdDecompressStreamBinding } = await binding
  const send = new ZstdCompressStreamBinding()
  let receive: InstanceType<typeof ZstdDecompressStreamBinding> | undefined
  try {
    receive = new ZstdDecompressStreamBinding()
    // The pinned binding uses the default level parameters. Level -7
    // advertises a 512 KiB window, within the App Server's 1 MiB limit.
    if (!send.begin(-7) || !receive.begin()) throw new Error('Could not initialize WebSocket compression.')
    return new ZstdStreams(send, receive)
  } catch (error) {
    send.delete()
    receive?.delete()
    throw error
  }
}

class ZstdStreams {
  private firstReceive = true
  private readonly decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

  constructor(private readonly send: StreamBinding, private readonly receive: StreamBinding) {}

  encode(raw: string): Uint8Array<ArrayBuffer> {
    let size = 0
    const chunks: Uint8Array<ArrayBuffer>[] = []
    const collect = (chunk: Uint8Array<ArrayBuffer>) => {
      size += chunk.length
      chunks.push(chunk)
    }
    const bytes = encoder.encode(raw)
    for (let offset = 0; offset < bytes.length; offset += maxBlockBytes) {
      if (!this.send.transform(bytes.subarray(offset, offset + maxBlockBytes), collect)) {
        throw new Error('Could not compress WebSocket message.')
      }
    }
    if (!this.send.flush(collect) || size === 0) throw new Error('Could not flush WebSocket message.')
    const message = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      message.set(chunk, offset)
      offset += chunk.length
    }
    return message
  }

  decode(message: ArrayBuffer): string {
    const bytes = new Uint8Array(message)
    let offset = 0
    if (this.firstReceive) {
      // The pinned protocol uses an open-ended frame: no content size,
      // dictionary ID, checksum, or single-segment flag.
      if (bytes.length < 6 || new DataView(message).getUint32(0, true) !== frameMagic ||
          bytes[4] !== 0 || bytes[5] > maxWindowDescriptor) {
        throw new Error('Invalid WebSocket zstd stream header.')
      }
      offset = 6
      this.firstReceive = false
    }

    let inputOffset = 0
    let decodedBytes = 0
    const text: string[] = []
    const chunks: Uint8Array<ArrayBuffer>[] = []
    const collect = (chunk: Uint8Array<ArrayBuffer>) => {
      decodedBytes += chunk.length
      if (decodedBytes <= maxMessageBytes && chunk.length) chunks.push(chunk)
    }
    // Each message ends at a block boundary. Decode one block at a time so
    // the binding yields before the next block can expand past the limit.
    while (offset < bytes.length) {
      if (bytes.length - offset < 3) throw new Error('Incomplete WebSocket zstd block header.')
      const header = bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
      const type = (header >> 1) & 3
      const size = header >> 3
      const end = offset + 3 + (type === 1 ? 1 : size)
      if ((header & 1) || type === 3 || size > maxBlockBytes || end > bytes.length) {
        throw new Error('Invalid WebSocket zstd block.')
      }

      if (!this.receive.transform(bytes.subarray(inputOffset, end), collect) || !this.receive.flush(collect)) {
        throw new Error('Could not decompress WebSocket message.')
      }
      if (decodedBytes > maxMessageBytes) throw new Error('Decompressed WebSocket message exceeds 64 MiB.')
      for (const chunk of chunks) text.push(this.decoder.decode(chunk, { stream: true }))
      chunks.length = 0
      offset = inputOffset = end
    }
    if (decodedBytes === 0) throw new Error('Empty WebSocket zstd message.')
    text.push(this.decoder.decode())
    return text.join('')
  }

  close(): void {
    this.send.delete()
    this.receive.delete()
  }
}
