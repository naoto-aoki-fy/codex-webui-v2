import { expect, test } from 'vitest'
import { isAbsoluteWorkspace, workspaceChild, workspaceFromUri, workspaceParent } from '../../src/codex/workspace-path.ts'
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
