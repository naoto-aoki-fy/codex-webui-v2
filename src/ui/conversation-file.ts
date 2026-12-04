import { standby } from './standby.ts'
import { allowedDimensions } from '../codex/image-input.ts'
import { resolveFilePath, type FileReference } from '../workspace/file-reference.ts'
import { absoluteCommandPath, textLimit, transferLimit, type WorkspaceFilesystem } from '../workspace/filesystem.ts'
import { previewImageType } from '../workspace/preview-image.ts'
import { element, scrollableText } from './text-block.ts'

export type ConversationFiles = () => { filesystem?: WorkspaceFilesystem; cwd: string; signal: AbortSignal }

function button(label: string, run: () => void, className?: string) {
  const node = element('button', className)
  node.type = 'button'
  node.textContent = label
  node.onclick = run
  return node
}

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = element('a')
  link.href = url
  link.download = name
  link.click()
  // Keep the URL alive until the browser has started the download.
  setTimeout(() => URL.revokeObjectURL(url), 1500)
}

function decodeText(bytes: Uint8Array, eof: boolean, allowControlCharacters = false) {
  try {
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: !eof })
    if (allowControlCharacters || !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) return value
  } catch {
    // Binary files are offered as downloads.
  }
}

function textPreview(value: string, line: number, eof: boolean) {
  const pre = scrollableText('File contents')
  let start = 0
  let current = 1
  const breaks = /\r\n?|\n/g
  while (current < line) {
    const match = breaks.exec(value)
    if (!match) break
    start = breaks.lastIndex
    current++
  }
  if (current !== line || (!eof && start === value.length)) pre.textContent = value
  else {
    const end = breaks.exec(value)?.index ?? value.length
    const mark = element('mark')
    mark.dataset.line = String(line)
    mark.textContent = value.slice(start, end)
    pre.append(value.slice(0, start), mark, value.slice(end))
  }
  return pre
}

function fileOperations(status: HTMLElement, canceled = '') {
  let latest: AbortSignal | undefined
  let pending = false
  const busy = () => pending && !latest?.aborted

  async function run(scope: AbortSignal, message: string, perform: (signal: AbortSignal) => Promise<void>) {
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
      await perform(signal)
      if (!signal.aborted) show('')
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
        if (decodeText(bytes, true, allowControlCharacters) === undefined) throw new Error('The file no longer contains valid UTF-8 text.')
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
  linkStyle = false,
) {
  const panel = element('div', 'conversation-file')
  panel.hidden = true
  const content = element('div', 'conversation-file-content')
  const actions = element('div', 'dialog-actions')
  const status = element('p')
  status.setAttribute('role', 'status')
  const operations = fileOperations(status)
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
    const path = entry && resolveFilePath(entry.path, cwd)
    const name = path?.split('/').at(-1) ?? ''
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
    if (!filesystem || !path) {
      status.textContent = filesystem ? 'The server file path could not be resolved.' : 'Connect to the App Server to read this file.'
      return
    }

    const saveOriginal = button('Save original file', () => void operations.run(scope, 'Saving original…', async signal => {
      const blob = await filesystem.download(path, signal)
      signal.throwIfAborted()
      save(blob, name)
    }))

    void operations.run(scope, 'Loading file…', async signal => {
      let blob: Blob | undefined
      let bytes: Uint8Array<ArrayBuffer>
      const line = entry.line
      if (line !== undefined) {
        const range = await filesystem.read(path, 0, textLimit, signal)
        signal.throwIfAborted()
        const value = decodeText(range.bytes, range.eof)
        if (value !== undefined) {
          standby.render(() => {
            if (signal.aborted) return
            const pre = textPreview(value, line, range.eof)
            content.append(pre)
            const mark = pre.querySelector('mark')
            if (mark) pre.scrollTop = mark.offsetTop
            if (!range.eof) {
              const truncated = element('p')
              truncated.textContent = 'Showing the first 256 KiB.'
              content.append(truncated)
            }
            actions.prepend(button('Open complete text', () => operations.openCompleteText(filesystem, path, scope)), saveOriginal)
          })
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
        save(blob ?? new Blob([bytes], { type: 'application/octet-stream' }), name)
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

  const trigger = button(label, open, linkStyle ? 'conversation-file-link' : undefined)
  trigger.setAttribute('aria-expanded', 'false')
  return { trigger, panel }
}
