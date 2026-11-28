import { expect, test } from 'vitest'
import { filePathReference, isAbsoluteWorkspace, workspaceChild, workspaceFromUri, workspaceParent, workspaceRelative, workspaceSearchPath } from '../../src/codex/workspace-path.ts'
import { validNotification, validResult } from '../../src/codex/wire.ts'

test('navigates Unix and Windows paths without rewriting an entered workspace', () => {
  expect(workspaceChild('/work/alias/../', 'é \\', 'unix')).toBe('/work/alias/../é \\')
  expect(workspaceParent('/work/é /', 'unix')).toBe('/work')
  expect(workspaceParent('/work/child/..', 'unix')).toBe('/')
  expect(workspaceParent('/work/.', 'unix')).toBe('/')
  expect(workspaceParent('/work/..', 'unix')).toBeUndefined()
  expect(workspaceParent('/', 'unix')).toBeUndefined()
  expect(workspaceChild('C:\\', 'Team ü', 'windows')).toBe('C:\\Team ü')
  expect(workspaceParent('C:\\Team ü', 'windows')).toBe('C:\\')
  expect(workspaceParent('C:/', 'windows')).toBeUndefined()
  expect(workspaceParent('\\\\server\\share\\folder', 'windows')).toBe('\\\\server\\share')
  expect(workspaceParent('\\\\server\\share\\', 'windows')).toBeUndefined()
  expect(workspaceParent('\\\\?\\C:\\Team ü', 'windows')).toBe('\\\\?\\C:\\')
  expect(workspaceParent('\\\\?\\UNC\\server\\share\\folder', 'windows')).toBe('\\\\?\\UNC\\server\\share')
  expect(workspaceParent('C:\\Team ü\\child\\..', 'windows')).toBe('C:\\')
  expect(isAbsoluteWorkspace('C:relative', 'windows')).toBe(false)
  expect(isAbsoluteWorkspace('/relative-to-current-drive', 'windows')).toBe(false)
  expect(isAbsoluteWorkspace('x\0y', 'unix')).toBe(false)
  for (const name of ['..', '.', '/absolute', 'child/grandchild']) {
    expect(workspaceChild('/work', name, 'unix')).toBeUndefined()
  }
  expect(workspaceChild('C:/', 'child\\grandchild', 'windows')).toBeUndefined()
})

test('decodes native local environment URIs without using browser URL path normalization', () => {
  expect(workspaceFromUri('file:///project/%C3%A9%20', 'unix')).toBe('/project/é ')
  expect(workspaceFromUri('file:///C:/Team%20A', 'windows')).toBe('C:/Team A')
  expect(workspaceFromUri('file://server/share/Team%20A', 'windows')).toBe('//server/share/Team A')
  expect(workspaceFromUri('file:///broken/%ff', 'unix')).toBeUndefined()
  expect(workspaceFromUri('https://example.test/workspace', 'unix')).toBeUndefined()
})

test('rejects malformed project and directory payloads', () => {
  expect(validResult('project/read', { project: { id: 'p', name: 'A', roots: ['/wrong'], metadata: {} } })).toBe(false)
  expect(validResult('project/read', { project: { id: 'p', name: 'A', roots: [], metadata: { wrong: 1 } } })).toBe(false)
  expect(validResult('fs/readDirectory', { entries: [{ fileName: 'child', isDirectory: 'true' }] })).toBe(false)
  expect(validNotification('project/changed', { projectId: 'p', changeType: 'unknown' })).toBe(false)
  expect(validNotification('thread/project/updated', { threadId: 'a', projectId: true })).toBe(false)
})

test('keeps native search results within their stated lexical root', () => {
  expect(workspaceSearchPath('/work', 'dir/space é.txt', 'unix')).toBe('/work/dir/space é.txt')
  expect(workspaceSearchPath('C:\\', 'dir/file.txt', 'windows')).toBe('C:\\dir\\file.txt')
  expect(workspaceSearchPath('\\\\server\\share', 'dir/file.txt', 'windows')).toBe('\\\\server\\share\\dir\\file.txt')
  expect(workspaceSearchPath('/work', '../file.txt', 'unix')).toBeUndefined()
  expect(workspaceSearchPath('/work', '/elsewhere/file.txt', 'unix')).toBeUndefined()
  expect(workspaceSearchPath('C:/work', 'C:file.txt', 'windows')).toBeUndefined()
  expect(workspaceRelative('/work', '/work-other/file.txt', 'unix')).toBeUndefined()
  expect(workspaceRelative('/work', '/work/dir/./file.txt', 'unix')).toBeUndefined()
  expect(workspaceRelative('/work', '/work/é file.txt', 'unix')).toBe('é file.txt')
  expect(filePathReference('/work/line\n" \\é.txt')).toBe('"/work/line\\n\\" \\\\é.txt"')
})

test('validates metadata and the pinned search result fields', () => {
  const metadata = { isDirectory: false, isFile: true, isSymlink: true, createdAtMs: 0, modifiedAtMs: 128 }
  expect(validResult('fs/getMetadata', metadata)).toBe(true)
  expect(validResult('fs/getMetadata', { ...metadata, modifiedAtMs: Infinity })).toBe(false)
  const match = { root: '/work', path: 'é.txt', file_name: 'é.txt', score: 8, match_type: 'file', indices: [0] }
  expect(validResult('fuzzyFileSearch', { files: [match] })).toBe(true)
  expect(validResult('fuzzyFileSearch', { files: [{ ...match, match_type: 'link' }] })).toBe(false)
})
