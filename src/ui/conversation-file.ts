import { standby } from './standby.ts'
import { allowedDimensions } from '../codex/image-input.ts'
import { resolveFilePath, type FileReference } from '../workspace/file-reference.ts'
import { absoluteCommandPath, textLimit, transferLimit, type WorkspaceFilesystem } from '../workspace/filesystem.ts'
import { previewImageType } from '../workspace/preview-image.ts'
import { decodeFileText, fileSource, lineRangeNotice } from './file-text.ts'
import { isMarkdownFile, mountMarkdownFile } from './markdown-file.ts'
import type { MarkdownView } from './markdown.ts'
import type { PreviewOwner } from './preview-controls.ts'
import { element } from './text-block.ts'

export type ConversationFiles = () => { filesystem?: WorkspaceFilesystem; cwd: string; signal: AbortSignal }

function button(label: string, run: () => void, className?: string) {
  const node = element('button', className)
  node.type = 'button'
  node.textContent = label
  node.onclick = run
  return node
}

export function saveFileBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = element('a')
  link.href = url
  link.download = name
  link.click()
  // Keep the URL alive until the browser has started the download.
  setTimeout(() => URL.revokeObjectURL(url), 1500)
}

function fileOperations(status: HTMLElement, canceled = '') {
  let latest: AbortSignal | undefined
  let pending = false
  const busy = () => pending && !latest?.aborted

  async function run(scope: AbortSignal, message: string, perform: (signal: AbortSignal) => Promise<string | void>) {
    if (busy() || scope.aborted) return
    const signal = latest = AbortSignal.any([scope])
    pending = true
    status.textContent = message
    const show = (text: string) => standby.render(() => {
      if (latest === signal) status.textContent = text
    })
    const cancel = () => show(canceled)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await perform(signal)
      if (!signal.aborted) show(result ?? '')
    } catch (error) {
      if (!signal.aborted) show(error instanceof Error ? error.message : 'File operation failed.')
    } finally {
      signal.removeEventListener('abort', cancel)
      if (latest === signal) pending = false
    }
  }

  function openCompleteText(filesystem: WorkspaceFilesystem, path: string, scope: AbortSignal,
    { allowControlCharacters = false } = {},
  ) {
    void run(scope, 'Loading complete text…', async signal => {
      const tab = window.open('about:blank', '_blank')
      if (!tab) throw new Error('Allow pop-ups to open the complete text.')
      let navigating = false
      const closeTab = () => tab.close()
      signal.addEventListener('abort', closeTab, { once: true })
      try {
        tab.opener = null
        signal.throwIfAborted()
        const { bytes } = await filesystem.readComplete(path, transferLimit, signal)
        signal.throwIfAborted()
        if (tab.closed) return
        if (decodeFileText(bytes, true, allowControlCharacters) === undefined) throw new Error('The file no longer contains valid UTF-8 text.')
        const url = URL.createObjectURL(new Blob([bytes], { type: 'text/plain;charset=utf-8' }))
        try {
          tab.location.replace(url)
          navigating = true
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 1500)
        }
      } finally {
        signal.removeEventListener('abort', closeTab)
        if (!navigating) tab.close()
      }
    })
  }

  return { busy, run, openCompleteText }
}

export function skillTextReader(files: ConversationFiles | undefined, lifetime: AbortSignal, status: HTMLElement) {
  const operations = fileOperations(status, 'Complete text read canceled.')
  return (recordedPath: string) => {
    if (operations.busy() || lifetime.aborted) return
    const access = files?.()
    if (access?.signal.aborted) return
    if (!access?.filesystem) {
      status.textContent = 'Connect to the App Server to read this file.'
      return
    }
    if (!absoluteCommandPath(recordedPath)) {
      status.textContent = 'The skill requires a normalized absolute server file path.'
      return
    }
    const scope = AbortSignal.any([lifetime, access.signal])
    operations.openCompleteText(access.filesystem, recordedPath, scope, { allowControlCharacters: true })
  }
}

export function conversationFile(
  label: string, reference: () => FileReference | undefined, files: ConversationFiles, lifetime: AbortSignal,
  link?: { markdown: MarkdownView; owner: PreviewOwner; notation?: boolean },
) {
  const panel = element('div', 'conversation-file')
  panel.hidden = true
  const content = element('div', 'conversation-file-content')
  const actions = element('div', 'dialog-actions')
  const status = element('p')
  status.setAttribute('role', 'status')
  const operations = fileOperations(status)
  const direct = element('span', 'answer-file-save')
  const directStatus = element('span')
  directStatus.setAttribute('role', 'status')
  const saveOperations = fileOperations(directStatus, 'Save canceled.')
  async function resolve(entry: FileReference, filesystem: WorkspaceFilesystem, cwd: string, signal: AbortSignal) {
    if (entry.repositoryRelative && !cwd.startsWith('/')) throw new Error('The thread has no server working directory.')
    const base = entry.repositoryRelative ? await filesystem.repositoryRoot(cwd.replace(/\/+$/, '') || '/', signal) : cwd
    const path = resolveFilePath(entry.path, base)
    if (!path) throw new Error('The server file path could not be resolved.')
    return path
  }
  const saveDirect = button('Save', () => {
    const entry = reference()
    const { filesystem, cwd, signal: session } = files()
    if (!entry || !filesystem) {
      directStatus.textContent = 'Connect to the App Server to save this file.'
      return
    }
    void saveOperations.run(AbortSignal.any([session, lifetime]), 'Saving…', async signal => {
      const path = await resolve(entry, filesystem, cwd, signal)
      const blob = await filesystem.download(path, signal)
      signal.throwIfAborted()
      saveFileBlob(blob, path.split('/').at(-1)!)
      return 'Saved'
    })
  })
  direct.append(saveDirect, directStatus)
  const close = button('Close preview', () => {
    collapse()
    trigger.focus()
  })
  panel.append(content, actions, status)

  let opened: AbortController | undefined
  let imageUrl: string | undefined

  function collapse() {
    opened?.abort()
    opened = undefined
    releaseImage()
    standby.render(() => {
      panel.hidden = true
      trigger.setAttribute('aria-expanded', 'false')
      content.replaceChildren()
      actions.replaceChildren()
      status.textContent = ''
    })
  }

  function releaseImage() {
    if (imageUrl) URL.revokeObjectURL(imageUrl)
    imageUrl = undefined
  }

  function open() {
    if (operations.busy() || lifetime.aborted) return
    if (opened) {
      collapse()
      return
    }
    const entry = reference()
    const { filesystem, cwd, signal: session } = files()
    opened = new AbortController()
    const scope = AbortSignal.any([lifetime, opened.signal, session])
    if (scope.aborted) {
      collapse()
      return
    }
    lifetime.addEventListener('abort', collapse, { once: true, signal: opened.signal })
    session.addEventListener('abort', collapse, { once: true, signal: opened.signal })
    // A live operation can move into a group while its preview is open.
    document.addEventListener('toggle', event => {
      const details = event.target
      if (details instanceof HTMLDetailsElement && !details.open && details.contains(panel)) collapse()
    }, { capture: true, signal: opened.signal })
    panel.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
    actions.append(close)
    if (!filesystem || !entry) {
      status.textContent = filesystem ? 'The server file path could not be resolved.' : 'Connect to the App Server to read this file.'
      return
    }

    void operations.run(scope, 'Loading file…', async signal => {
      const path = await resolve(entry, filesystem, cwd, signal)
      signal.throwIfAborted()
      const name = path.split('/').at(-1)!
      if (link?.notation) {
        const resolved = element('p', 'conversation-file-path')
        resolved.textContent = path
        standby.render(() => { if (!signal.aborted) content.append(resolved) })
      }
      const saveOriginal = button('Save original file', () => void operations.run(scope, 'Saving original…', async signal => {
        const blob = await filesystem.download(path, signal)
        signal.throwIfAborted()
        saveFileBlob(blob, name)
      }))
      let blob: Blob | undefined
      let bytes: Uint8Array<ArrayBuffer>
      const line = entry.line
      const markdown = link && isMarkdownFile(path) ? link : undefined
      const sourceOnly = link && /\.mdx$/i.test(path)
      if (line !== undefined || markdown || sourceOnly || link?.notation) {
        const range = await filesystem.read(path, 0, textLimit, signal)
        signal.throwIfAborted()
        const value = decodeFileText(range.bytes, range.eof)
        if (value !== undefined || markdown || sourceOnly) {
          standby.render(() => {
            if (signal.aborted) return
            if ((!markdown && !sourceOnly && !link?.notation) || range.meta.size <= transferLimit) {
              actions.prepend(button('Open complete text', () => operations.openCompleteText(filesystem, path, scope)), saveOriginal)
            } else actions.prepend('Complete source and download are limited to 10 MiB.')
            if (value === undefined) return
            if (markdown) {
              mountMarkdownFile(content, markdown.markdown, markdown.owner, filesystem, path, value, range, scope,
                (message, perform) => { void operations.run(scope, message, perform) }, line, entry.endLine)
              return
            }
            const pre = fileSource(value, range.eof, line, entry.endLine)
            content.append(pre)
            const mark = pre.querySelector('mark')
            if (mark) pre.scrollTop = mark.offsetTop
            const notice = lineRangeNotice(pre, range.eof, entry.endLine ?? line)
            if (notice) content.append(notice)
            if (!range.eof) {
              const truncated = element('p')
              truncated.textContent = 'Showing the first 256 KiB.'
              content.append(truncated)
            }
          })
          if (value === undefined) throw new Error('Text preview requires UTF-8 text without binary control characters.')
          return
        }
        if (range.eof) bytes = range.bytes
        else {
          blob = await filesystem.download(path, signal)
          bytes = new Uint8Array(await blob.arrayBuffer())
        }
      } else {
        blob = await filesystem.download(path, signal)
        bytes = new Uint8Array(await blob.arrayBuffer())
      }
      signal.throwIfAborted()
      const image = previewImageType(bytes)
      if (!image) {
        saveFileBlob(blob ?? new Blob([bytes], { type: 'application/octet-stream' }), name)
        collapse()
        return
      }
      standby.render(() => { if (!signal.aborted) actions.prepend(saveOriginal) })
      const preview = element('img', 'historical-image')
      preview.alt = name
      imageUrl = URL.createObjectURL(new Blob([bytes], { type: image.mime }))
      preview.src = imageUrl
      try {
        await preview.decode()
        signal.throwIfAborted()
        if (!allowedDimensions(preview.naturalWidth, preview.naturalHeight)) throw new Error('Image dimensions exceed the preview limit.')
      } catch (error) {
        if (!signal.aborted) releaseImage()
        throw error instanceof DOMException ? new Error('Could not decode the image.') : error
      }
      standby.render(() => { if (!signal.aborted) content.append(preview) })
    })
  }

  const trigger = button(label, open, link ? 'conversation-file-link' : undefined)
  trigger.setAttribute('aria-expanded', 'false')
  return { trigger, panel, saveFile: direct }
}
