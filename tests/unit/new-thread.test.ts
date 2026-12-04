import { afterEach, expect, test, vi } from 'vitest'
import { NewThreadDraft, newThreadDirectory } from '../../src/state/new-thread.ts'

afterEach(() => vi.unstubAllGlobals())

test('resolves the directory from the link, project and last location in order', () => {
  expect(newThreadDirectory('/linked', '/project', '/last')).toBe('/linked')
  expect(newThreadDirectory(undefined, '/project', '/last')).toBe('/project')
  expect(newThreadDirectory(undefined, undefined, '/last')).toBe('/last')
  expect(newThreadDirectory('/linked', '/project', '/last', '')).toBe('')
})

test('retains the manual path, body and per-provider settings by destination and link', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  const target = { cwd: '/linked', project: 'team' }
  const hash = '#/new?cwd=%2Flinked&project=team'
  const endpoint = 'wss://local/one'
  const draft = new NewThreadDraft(endpoint, hash, target)
  expect(draft.project).toBe('team')
  draft.project = 'other'
  expect(draft.cwd('/other', '/last')).toBe('/other')
  draft.setDirectory('/manual ')
  draft.project = ''
  draft.body = 'First message'
  draft.setPolicy('approval', 'untrusted')
  draft.setPolicy('sandbox', 'server-default')
  draft.provider = ''
  draft.setModelChoice('alpha', { modelId: 'a', effort: 'high' })
  const betaSaved = { modelId: 'b', effort: 'medium' }
  expect(draft.modelChoice('beta', betaSaved)).toEqual(betaSaved)
  draft.setModelChoice('beta', {})
  expect(draft.modelChoice('beta', betaSaved).modelId).toBeUndefined()
  expect(draft.modelChoice('alpha', {}).effort).toBe('high')

  const restored = new NewThreadDraft(endpoint, hash, target)
  expect(restored.body).toBe('First message')
  expect(restored.policies).toEqual({ approval: 'untrusted', sandbox: 'server-default' })
  expect(restored.project).toBe('')
  expect(restored.cwd(undefined, '/last')).toBe('/manual ')
  expect(restored.provider).toBe('')
  expect(restored.modelChoice('alpha', {}).modelId).toBe('a')
  expect(new NewThreadDraft(endpoint, '#/new', null).body).toBe('')
  expect(new NewThreadDraft('wss://local/two', hash, target).policies).toEqual({})
  restored.clear()
  expect(new NewThreadDraft(endpoint, hash, target).body).toBe('')
  expect(new NewThreadDraft(endpoint, hash, target).policies).toEqual({})
})
