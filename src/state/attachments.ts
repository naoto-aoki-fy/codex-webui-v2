import { absoluteCommandPath, transferLimit, uploadCountLimit, uploadTotalLimit } from '../workspace/filesystem.ts'
import { isRecord } from '../rpc/client.ts'
import type { Preferences } from '../storage/preferences.ts'
import { imageCountLimit, imageDataUrl, imageFileLimit, imageTotalLimit, imageType, validateRaster } from '../codex/image-input.ts'

export type Attachment = {
  id: number
  name: string
  size: number
  kind: 'image' | 'file'
  url?: string
  file?: File
  reference?: { path: string; checksum: number }
  verified?: object
  transfer?: AbortController
  progress?: number
  error?: string
}

const allDraftsLimit = 24 * 1024 * 1024

export class Attachments {
  private serial = 0
  private readonly drafts = new Map<string, { entries: Attachment[]; error?: string }>()

  constructor(private readonly changed: () => void, private readonly preferences?: Preferences) {}

  entries(key: string) { return this.load(key)?.entries ?? [] }

  private load(key: string): { entries: Attachment[]; error?: string } | undefined {
    const existing = this.drafts.get(key)
    if (existing) return existing
    const raw = this.preferences?.get(key)
    if (!raw || raw.length > 24_000) return
    try {
      const saved: unknown = JSON.parse(raw)
      if (!Array.isArray(saved)) return
      const entries: Attachment[] = []
      let total = 0
      for (const value of saved.slice(0, uploadCountLimit)) {
        if (!isRecord(value) || typeof value.name !== 'string' || value.name.length > 255
          || typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > transferLimit
          || typeof value.path !== 'string' || !absoluteCommandPath(value.path)
          || !/\/[a-f0-9]{32}-[a-zA-Z0-9._-]{1,100}$/.test(value.path)
          || typeof value.checksum !== 'number' || !Number.isInteger(value.checksum)
          || value.checksum < 0 || value.checksum > 0xffffffff || total + value.size > uploadTotalLimit) continue
        total += value.size
        entries.push({ id: ++this.serial, kind: 'file', name: value.name, size: value.size,
          reference: { path: value.path, checksum: value.checksum } })
      }
      const draft = { entries }
      this.drafts.set(key, draft)
      return draft
    } catch { return undefined }
  }

  private persist(key: string) {
    const saved = this.entries(key).flatMap(entry => entry.reference
      ? [{ name: entry.name, size: entry.size, ...entry.reference }] : [])
    this.preferences?.set(key, saved.length ? JSON.stringify(saved) : '')
  }

  warn(key: string, message: string) {
    const draft = this.load(key) ?? { entries: [] }
    draft.error = message
    this.drafts.set(key, draft)
    this.changed()
  }

  addFiles(key: string, files: readonly File[]) {
    const draft = this.load(key) ?? { entries: [] }
    this.drafts.set(key, draft)
    const scoped = draft.entries.filter(entry => entry.kind === 'file')
    const local = [...this.drafts.values()].flatMap(scope => scope.entries).filter(entry => entry.file)
    let count = scoped.length
    let total = scoped.reduce((sum, entry) => sum + entry.size, 0)
    let localCount = local.length
    let localSize = local.reduce((sum, entry) => sum + entry.size, 0)
    for (const file of files) {
      if (count >= uploadCountLimit || total + file.size > uploadTotalLimit || file.size > transferLimit
        || localSize + file.size > 2 * uploadTotalLimit || localCount >= 32) {
        draft.error = 'Choose up to 4 files per draft, 10 MiB each and 20 MiB total. Remove unused files from other drafts if needed.'
        break
      }
      draft.entries.push({ id: ++this.serial, kind: 'file', name: file.name.slice(-255), size: file.size, file })
      count++
      total += file.size
      localSize += file.size
      localCount++
    }
    this.changed()
  }

  async prepare(
    key: string, id: number, session: object,
    operation: (entry: Attachment, signal: AbortSignal, progress: (bytes: number) => void) => Promise<Attachment['reference']>,
  ) {
    const entry = this.entries(key).find(candidate => candidate.id === id && candidate.kind === 'file')
    if (!entry || entry.transfer || (!entry.file && !entry.reference) || (entry.file && entry.error)) return
    const controller = new AbortController()
    entry.transfer = controller
    entry.error = undefined
    entry.progress = 0
    this.changed()
    const current = () => this.entries(key).includes(entry)
    try {
      const reference = await operation(entry, controller.signal, bytes => {
        if (current() && bytes !== entry.progress) {
          entry.progress = bytes
          this.changed()
        }
      })
      controller.signal.throwIfAborted()
      if (!current()) return
      entry.reference = reference
      entry.verified = session
      entry.file = undefined
      this.persist(key)
    } catch (error) {
      if (!current()) return
      const message = error instanceof Error ? error.message : 'Could not prepare the attachment.'
      entry.error = entry.file ? `${message} Check the server directory before selecting the file again.` : message
      entry.verified = undefined
      if (entry.file) entry.file = undefined
    } finally {
      if (current()) {
        delete entry.transfer
        delete entry.progress
        this.changed()
      }
    }
  }

  cancel(key: string, id: number) {
    this.entries(key).find(entry => entry.id === id)?.transfer?.abort(new Error('Attachment preparation cancelled.'))
  }
  error(key: string) { return this.drafts.get(key)?.error }

  async add(key: string, files: FileList | readonly File[]) {
    if (!files.length) return
    const draft = this.load(key) ?? { entries: [] }
    this.drafts.set(key, draft)
    const added: { file: File; entry: Attachment }[] = []
    let total = [...this.drafts.values()].flatMap(scope => scope.entries)
      .reduce((sum, entry) => sum + (entry.error || entry.kind !== 'image' ? 0 : entry.size), 0)
    let size = draft.entries.reduce((sum, entry) => sum + (entry.error || entry.kind !== 'image' ? 0 : entry.size), 0)
    let count = draft.entries.filter(entry => entry.kind === 'image').length
    for (const file of files) {
      if (count >= imageCountLimit) {
        draft.error = `Only ${imageCountLimit} images fit in one draft. Review the selected images.`
        break
      }
      const entry: Attachment = { id: ++this.serial, kind: 'image', name: file.name, size: file.size }
      count++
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
        await validateRaster(new Blob([bytes], { type: mime }), () => draft.entries.includes(entry))
        if (draft.entries.includes(entry)) entry.url = imageDataUrl(bytes, mime)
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
    for (const entry of draft.entries) if (ids.has(entry.id)) entry.transfer?.abort(new Error('Attachment removed.'))
    draft.entries = draft.entries.filter(entry => !ids.has(entry.id))
    this.persist(key)
    if (!draft.entries.length && !draft.error) this.drafts.delete(key)
    this.changed()
  }
}
