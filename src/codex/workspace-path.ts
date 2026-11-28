const driveRoot = /^[A-Za-z]:[/\\]/
const shareRoot = /^[/\\]{2}[^/\\]+[/\\][^/\\]+/
const windowsDevicePrefix = /^\\\\[?.]\\/
const deviceDriveRoot = /^\\\\[?.]\\[A-Za-z]:\\/
const deviceShareRoot = /^\\\\[?.]\\UNC\\[^\\]+\\[^\\]+/i

function windowsRoot(path: string) {
  if (windowsDevicePrefix.test(path)) {
    return path.match(deviceDriveRoot)?.[0] ?? path.match(deviceShareRoot)?.[0]
  }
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
  if (!isAbsoluteWorkspace(path, platform)) return
  const windows = windowsPath(path, platform)
  const root = windows ? windowsRoot(path) : path.match(/^\/+/)?.[0]
  if (!root) return
  // App Server resolves dot segments when reading an absolute path. Track
  // component boundaries so Parent follows that path while preserving its spelling.
  const ends: number[] = []
  const components = windows ? /[^/\\]+/g : /[^/]+/g
  for (const match of path.slice(root.length).matchAll(components)) {
    if (match[0] === '..') ends.pop()
    else if (match[0] !== '.') ends.push(root.length + match.index + match[0].length)
  }
  if (!ends.length) return
  ends.pop()
  return path.slice(0, ends.at(-1) ?? root.length)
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
