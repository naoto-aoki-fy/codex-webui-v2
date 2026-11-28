const driveRoot = /^[A-Za-z]:[/\\]/
const shareRoot = /^[/\\]{2}[^/\\]+[/\\][^/\\]+/

function windowsRoot(path: string) {
  return path.match(driveRoot)?.[0] ?? path.match(shareRoot)?.[0]
}

function windowsPath(path: string, platform: string) {
  return platform === 'windows' || (!platform && !!windowsRoot(path))
}

export function isAbsoluteWorkspace(path: string, platform: string) {
  if (path.includes('\0')) return false
  return windowsPath(path, platform) ? !!windowsRoot(path) : path.startsWith('/')
}

export function workspaceChild(path: string, name: string, platform: string) {
  const windows = windowsPath(path, platform)
  const separators = windows ? /[/\\]/ : /\//
  if (!name || name === '.' || name === '..' || name.includes('\0') || separators.test(name)
    || (windows && name.includes(':'))) return
  const separator = windows ? path.match(/[/\\](?!.*[/\\])/)?.[0] ?? '\\' : '/'
  return separators.test(path.at(-1) ?? '') ? path + name : path + separator + name
}

export function workspaceParent(path: string, platform: string) {
  const windows = windowsPath(path, platform)
  const root = windows ? windowsRoot(path) : path.match(/^\/+/)?.[0]
  const rootLength = root?.length ?? (windows ? 0 : 1)
  if (!isAbsoluteWorkspace(path, platform)) return
  const separators = windows ? /[/\\]+$/ : /\/+$/
  const rest = path.slice(rootLength).replace(separators, '')
  if (!rest) return
  const index = windows ? Math.max(rest.lastIndexOf('/'), rest.lastIndexOf('\\')) : rest.lastIndexOf('/')
  return index < 0 ? path.slice(0, rootLength) : path.slice(0, rootLength + index).replace(separators, '')
}

export function workspaceFromUri(uri: string, platform: string) {
  const parts = /^file:\/\/([^/]*)(\/[^?#]*)$/.exec(uri)
  if (!parts) return
  const [, host, encoded] = parts
  try {
    const path = decodeURIComponent(encoded)
    if (platform === 'windows') {
      if (host && host !== 'localhost') {
        const share = `//${host}${path}`
        if (isAbsoluteWorkspace(share, platform)) return share
      } else if (isAbsoluteWorkspace(path.slice(1), platform)) return path.slice(1)
    } else if ((!host || host === 'localhost') && isAbsoluteWorkspace(path, platform)) return path
  } catch {
    // Malformed environment metadata is not a starting location.
  }
}
