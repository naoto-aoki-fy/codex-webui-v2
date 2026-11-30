import { expect, test } from 'vitest'
import { pageTitle } from '../../src/ui/page-title.ts'

test('uses the conversation name and final workspace component in the tab title', () => {
  expect(pageTitle()).toBe('Codex WebUI')
  expect(pageTitle('Conversation')).toBe('Conversation - Codex WebUI')
  expect(pageTitle('Renamed thread', '/work/app/')).toBe('Renamed thread - app - Codex WebUI')
  expect(pageTitle('Root thread', '/')).toBe('Root thread - / - Codex WebUI')
  expect(pageTitle('Windows thread', 'C:\\work\\app\\')).toBe('Windows thread - app - Codex WebUI')
  expect(pageTitle('Linux thread', '/work/app\\', 'unix')).toBe('Linux thread - app\\ - Codex WebUI')
})
