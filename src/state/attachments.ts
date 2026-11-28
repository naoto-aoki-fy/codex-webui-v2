import { imageCountLimit, imageDataUrl, imageFileLimit, imageTotalLimit, imageType } from '../codex/image-input.ts'

export type Attachment = {
  id: number
  name: string
  size: number
  url?: string
  error?: string
}

const allDraftsLimit = 24 * 1024 * 1024

export class Attachments {
  private serial = 0
  private decoding = Promise.resolve()
  private readonly drafts = new Map<string, { entries: Attachment[]; error?: string }>()

  constructor(private readonly changed: () => void) {}

  entries(key: string) { return this.drafts.get(key)?.entries ?? [] }
  error(key: string) { return this.drafts.get(key)?.error }

  async add(key: string, files: FileList | readonly File[]) {
    if (!files.length) return
    const draft = this.drafts.get(key) ?? { entries: [] }
    this.drafts.set(key, draft)
    const added: { file: File; entry: Attachment }[] = []
    let total = [...this.drafts.values()].flatMap(scope => scope.entries)
      .reduce((sum, entry) => sum + (entry.error ? 0 : entry.size), 0)
    let size = draft.entries.reduce((sum, entry) => sum + (entry.error ? 0 : entry.size), 0)
    for (const file of files) {
      if (draft.entries.length >= imageCountLimit) {
        draft.error = `Only ${imageCountLimit} images fit in one draft. Review the selected images.`
        break
      }
      const entry: Attachment = { id: ++this.serial, name: file.name, size: file.size }
      if (!file.size || file.size > imageFileLimit) entry.error = 'Choose an image between 1 byte and 2 MiB.'
      else if (size + file.size > imageTotalLimit) entry.error = 'Images in one draft can total up to 4 MiB.'
      else if (total + file.size > allDraftsLimit) entry.error = 'Remove images from other drafts to free memory.'
      else {
        size += file.size
        total += file.size
        added.push({ file, entry })
      }
      draft.entries.push(entry)
    }
    this.changed()
    await Promise.all(added.map(async ({ file, entry }) => {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        if (!draft.entries.includes(entry)) return
        const mime = imageType(bytes)
        if (!mime) throw new Error()
        // Compressed byte limits do not bound the cost of simultaneous raster decodes.
        const decode = this.decoding.then(async () => {
          if (!draft.entries.includes(entry)) return
          const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }))
          bitmap.close()
          if (draft.entries.includes(entry)) entry.url = imageDataUrl(bytes, mime)
        })
        this.decoding = decode.catch(() => {})
        await decode
      } catch {
        entry.error = 'Choose a readable PNG or JPEG with at most 12 megapixels.'
      }
      if (draft.entries.includes(entry)) this.changed()
    }))
  }

  dismissError(key: string) {
    const draft = this.drafts.get(key)
    if (!draft) return
    delete draft.error
    if (!draft.entries.length) this.drafts.delete(key)
    this.changed()
  }

  remove(key: string, ids: ReadonlySet<number>) {
    const draft = this.drafts.get(key)
    if (!draft) return
    draft.entries = draft.entries.filter(entry => !ids.has(entry.id))
    if (!draft.entries.length && !draft.error) this.drafts.delete(key)
    this.changed()
  }
}
