import { absoluteCommandPath } from './filesystem.ts'

export type FileReference = { path: string; line?: number }

export function localFileReference(href: string): FileReference | undefined {
  if (!href || /^[#?]/.test(href) || href.startsWith('//') || /[\\?#\u0000-\u001f\u007f]/u.test(href)) return
  const fileUrl = /^file:\/\/\/(?!\/)/i.test(href)
  const destination = fileUrl ? href.slice('file://'.length) : href
  const suffix = /:([0-9]+)$/.exec(destination)
  const encodedPath = suffix ? destination.slice(0, suffix.index) : destination
  if (!fileUrl && (/^[a-z][a-z\d+.-]*:/i.test(encodedPath)
    || (/^[a-z][a-z\d+.-]*:/i.test(destination) && !(suffix && encodedPath.includes('.'))))) return
  const line = suffix ? Number(suffix[1]) : undefined
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) return
  try {
    const path = decodeURIComponent(encodedPath)
    if (path && !path.startsWith('//') && !/[\\\u0000-\u001f\u007f]/u.test(path)) return { path, line }
  } catch {
    // Invalid URL escapes cannot address a file.
  }
}

export function resolveFilePath(path: string, cwd: string) {
  if (!path || path.startsWith('//') || /[\u0000-\u001f\u007f]/u.test(path)
    || /(?:\/|(?:^|\/)\.{1,2})$/.test(path)) return
  if (!path.startsWith('/') && (!cwd.startsWith('/') || cwd.startsWith('//'))) return
  const parts: string[] = []
  for (const part of (path.startsWith('/') ? path : `${cwd}/${path}`).split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  const absolute = '/' + parts.join('/')
  if (absoluteCommandPath(absolute)) return absolute
}
