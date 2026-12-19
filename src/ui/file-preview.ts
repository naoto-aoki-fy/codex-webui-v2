import { imageType, validateRaster } from '../codex/image-input.ts'
import { imageLimit, textLimit, transferLimit, type WorkspaceFilesystem } from '../workspace/filesystem.ts'
import { isMarkdownFile, mountMarkdownFile } from './markdown-file.ts'
import type { MarkdownView } from './markdown.ts'
import { copyText, element, scrollableText } from './text-block.ts'

function action(label: string, run: () => void) {
  const control = element('button')
  control.type = 'button'
  control.textContent = label
  control.onclick = run
  return control
}

export function mountFilePreview(
  filesystem: WorkspaceFilesystem, path: string, dialog: HTMLDialogElement,
  panel: HTMLElement, signal: AbortSignal, markdown: MarkdownView,
) {
  const name = path.split('/').at(-1) ?? ''
  const raster = /\.(png|jpe?g)$/i.test(name)
  const markdownFile = isMarkdownFile(name)
  const text = !name.includes('.') || /\.(txt|text|mdx|rst|adoc|jsonl?|ya?ml|xml|csv|tsv|log|ini|conf|config|env|toml|cfg|properties|sql|css|js|jsx|mts|mjs|cjs|tsx?|py|sh|bash|zsh|rb|php|rs|go|java|kt|cs|c|h|cpp|hpp|swift|vue|svelte|tf|diff|patch|gitignore|editorconfig)$/i.test(name)
  const summary = element('p')
  summary.setAttribute('role', 'status')
  const preview = element('div', 'file-preview')
  const actions = element('div', 'dialog-actions')
  const result = element('p')
  result.setAttribute('role', 'status')
  const progress = element('progress')
  progress.hidden = true
  progress.setAttribute('aria-label', 'Download progress')
  const current = () => !signal.aborted && dialog.open && panel.isConnected
  let operation: AbortController | undefined
  let previewLifetime: AbortController | undefined
  let objectUrl: string | undefined
  let size = 0
  let downloaded: { url: string; timer: ReturnType<typeof setTimeout> } | undefined

  const clearPreview = () => {
    previewLifetime?.abort()
    previewLifetime = undefined
    preview.replaceChildren()
    if (objectUrl) URL.revokeObjectURL(objectUrl)
    objectUrl = undefined
  }
  const releaseDownload = () => {
    if (!downloaded) return
    clearTimeout(downloaded.timer)
    URL.revokeObjectURL(downloaded.url)
    downloaded = undefined
  }
  signal.addEventListener('abort', () => {
    operation?.abort()
    clearPreview()
    // Download URLs expire on their own so the browser can start saving after closing.
  }, { once: true })

  const show = action(raster ? 'Preview image' : 'Preview text', () => void run('Loading preview…', loadPreview))

  async function loadPreview(transfer: AbortSignal) {
    clearPreview()
    const range = raster ? await filesystem.readComplete(path, imageLimit, transfer)
      : await filesystem.read(path, 0, textLimit, transfer)
    const { bytes, eof, meta } = range
    if (!current() || transfer.aborted) return
    if (raster) {
      const mime = imageType(bytes)
      if (!mime) throw new Error('Choose a readable static PNG or JPEG with at most 12 megapixels.')
      const blob = new Blob([bytes], { type: mime })
      try { await validateRaster(blob, () => current() && !transfer.aborted) }
      catch { throw new Error('Could not decode the image.') }
      if (!current() || transfer.aborted) return
      objectUrl = URL.createObjectURL(blob)
      const image = element('img')
      image.alt = name
      image.src = objectUrl
      preview.append(image)
    } else {
      let value: string
      try {
        value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: !eof })
      } catch { throw new Error('Text preview requires valid UTF-8.') }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
        throw new Error('This file contains binary control characters.')
      }
      if (markdownFile) {
        previewLifetime = new AbortController()
        markdown.useTarget(preview, dialog, previewLifetime.signal)
        mountMarkdownFile(preview, markdown, ['workspace'], filesystem, path, value, range, previewLifetime.signal,
          (message, perform) => { void run(message, perform, false) })
        return 'Preview loaded.'
      }
      const block = scrollableText('File contents')
      block.textContent = value
      const copy = (label: string) => action(label, async () => {
        const copied = await copyText(value, dialog)
        if (current()) result.textContent = copied ? 'Copied' : 'Could not copy. Select the displayed text to copy it.'
      })
      const copyActions = element('div', 'dialog-actions')
      copyActions.append(copy('Copy visible preview'))
      if (eof) copyActions.append(copy('Copy complete file'))
      if (!eof) {
        const truncation = element('p')
        truncation.textContent = `Truncated preview · ${bytes.length.toLocaleString()} of ${meta.size.toLocaleString()} bytes`
        preview.append(truncation)
      }
      preview.append(block, copyActions)
    }
    return 'Preview loaded.'
  }
  const download = action('Download file', () => void run('Starting download…', async transfer => {
    progress.hidden = false
    progress.removeAttribute('value')
    progress.max = size || 1
    const blob = await filesystem.download(path, transfer, received => {
      if (!current() || transfer.aborted) return
      progress.value = received
      result.textContent = `${received.toLocaleString()} bytes received`
    })
    if (!current() || transfer.aborted) return
    releaseDownload()
    const url = URL.createObjectURL(blob)
    downloaded = { url, timer: setTimeout(releaseDownload, 1500) }
    const link = element('a')
    link.href = url
    const safe = name.replace(/[\\/\u0000-\u001f\u007f]/gu, '_').slice(0, 240)
    link.download = safe && !/^\.+$/.test(safe) ? safe : 'download'
    actions.append(link)
    link.click()
    link.remove()
    result.textContent = `Download ready · ${blob.size.toLocaleString()} bytes`
  }))
  const cancel = action('Cancel operation', () => operation?.abort(new Error('File operation cancelled.')))
  cancel.hidden = true

  async function run(message: string, perform: (transfer: AbortSignal) => Promise<string | void>, moveFocus = true) {
    if (!current() || operation) return
    const controller = operation = new AbortController()
    show.disabled = download.disabled = true
    cancel.hidden = false
    if (moveFocus) cancel.focus()
    result.textContent = message
    try {
      const feedback = await perform(controller.signal)
      if (feedback && current() && !controller.signal.aborted) result.textContent = feedback
    } catch (error) {
      if (current()) result.textContent = error instanceof Error ? error.message : 'File operation failed.'
    } finally {
      operation = undefined
      if (current()) {
        const restoreFocus = document.activeElement === cancel
        show.disabled = download.disabled = false
        progress.hidden = cancel.hidden = true
        if (restoreFocus) (message === 'Loading preview…' ? show : download).focus()
      }
    }
  }

  panel.append(summary, actions, result, progress, preview)
  void filesystem.check().then(async capabilities => {
    if (!current() || !capabilities.read) return
    try {
      const meta = await filesystem.stat(path, signal)
      if (!current()) return
      size = meta.size
      const modified = new Date(meta.modifiedMs)
      const stamp = Number.isFinite(+modified) ? ` · Modified ${modified.toLocaleString()}` : ''
      summary.textContent = `${size.toLocaleString()} bytes${stamp}`
      if (meta.kind !== 'file') {
        summary.textContent += ' · Content operations require a regular file without symbolic links.'
        return
      }
      if (raster && size > imageLimit) summary.textContent += ' · Image preview limited to 5 MiB.'
      else if (raster || text || markdownFile) actions.append(show)
      else summary.textContent += ' · Preview unavailable for this format.'
      if (size <= transferLimit) actions.append(download)
      else summary.textContent += ' · Download limited to 10 MiB.'
      actions.append(cancel)
      if (markdownFile) void run('Loading preview…', loadPreview, false)
    } catch (error) {
      if (current()) summary.textContent = error instanceof Error ? error.message : 'Could not read file metadata.'
    }
  })
}
