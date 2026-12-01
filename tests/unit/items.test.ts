import { lexer } from 'marked'
import { afterEach, expect, test, vi } from 'vitest'
import { validNotification } from '../../src/codex/wire.ts'
import { diffParts } from '../../src/ui/diff.ts'
import { executionPlanMarkdown, executionStatus, reasoningParts } from '../../src/ui/items.ts'
import { parseMarkdown } from '../../src/ui/markdown.ts'
import { copyText } from '../../src/ui/text-block.ts'

afterEach(() => vi.unstubAllGlobals())

test('orders summary sections and uses only the native summary and indexed summary deltas', () => {
  expect(reasoningParts({
    id: 'reasoning', live: true, completed: false, delta: '',
    item: { id: 'reasoning', type: 'reasoning', summary: ['First'], content: ['Raw reasoning'] },
    summaryDeltas: new Map([[45, 'Last'], [1, 'Second'], [0, ' part'], [2, '']]),
  })).toEqual(['First part', 'Second', 'Last'])
})

test('presents native execution statuses and leaves absent status blank', () => {
  expect(['inProgress', 'completed', 'failed', 'declined', undefined].map(executionStatus))
    .toEqual(['Running', 'Completed', 'Failed', 'Declined', ''])
  expect(executionStatus('constructor')).toBe('constructor')
})

test('copies the execution plan with ordered statuses and indented Markdown continuations', () => {
  expect(executionPlanMarkdown({ threadId: 'thread', turnId: 'turn', explanation: '**Why**', plan: [
    { step: 'Check **output**\n\n```txt\n  exact  \n```', status: 'inProgress' },
    { step: 'Review\n- Follow-up', status: 'pending' },
    { step: '[Report](https://example.org)', status: 'completed' },
  ] }, lexer)).toBe('**Why**\n\n1. [In progress] Check **output**\n\n   ```txt\n     exact  \n   ```\n2. [Pending] Review\n   - Follow-up\n3. [Completed] [Report](https://example.org)')
})

test('keeps a leading block quote or fence inside its copied plan step', () => {
  const source = executionPlanMarkdown({ threadId: 'thread', turnId: 'turn', explanation: null, plan: [
    { step: '> **Review**', status: 'pending' },
    { step: '```txt\n  exact  \n```', status: 'inProgress' },
    { step: 'Finish', status: 'completed' },
  ] }, lexer)
  const [list, ...remaining] = parseMarkdown(source, lexer)
  expect(remaining).toEqual([])
  expect(list).toMatchObject({ type: 'list', items: [
    { tokens: [{ raw: '[Pending]' }, { type: 'space' }, { type: 'blockquote', text: '**Review**' }] },
    { tokens: [{ raw: '[In progress]' }, { type: 'space' }, { type: 'code', lang: 'txt', text: '  exact  ' }] },
    { tokens: [{ raw: '[Completed] Finish' }] },
  ] })
})

test('copies a valid ordered plan while the Markdown lexer is unavailable', () => {
  const source = executionPlanMarkdown({ threadId: 'thread', turnId: 'turn', explanation: null, plan: [
    { step: '> Review', status: 'pending' },
    { step: '~~~txt\n  exact  \n~~~', status: 'inProgress' },
    { step: 'Finish', status: 'completed' },
  ] })
  expect(source).toBe('1. [Pending]\n\n   > Review\n2. [In progress]\n\n   ~~~txt\n     exact  \n   ~~~\n3. [Completed]\n\n   Finish')
  const [list, ...remaining] = parseMarkdown(source, lexer)
  expect(remaining).toEqual([])
  expect(list).toMatchObject({ type: 'list', items: [
    { tokens: [{ raw: '[Pending]' }, { type: 'space' }, { type: 'blockquote' }] },
    { tokens: [{ raw: '[In progress]' }, { type: 'space' }, { type: 'code', text: '  exact  ' }] },
    { tokens: [{ raw: '[Completed]' }, { type: 'space' }, { raw: 'Finish' }] },
  ] })
})

test('classifies diff headers, hunk boundaries and changes while preserving source text', () => {
  const diff = 'diff --git a/file b/file\r\n--- a/file\n+++ b/file\n@@ -1,2 +1,2 @@\n--- removed\n+++ added\n unchanged\n\\ No newline at end of file'
  const parts = diffParts(diff)
  expect(parts.map(part => part.kind)).toEqual(['header', 'hunk', 'removed', 'added', 'context'])
  expect(parts.map(part => part.text).join('')).toBe(diff)
  expect(diffParts('+only addition')).toEqual([{ kind: 'added', text: '+only addition' }])
  expect(diffParts('')).toEqual([])
})

test('validates native presentation events and tolerates absent execution metadata', () => {
  const base = { threadId: 'thread', turnId: 'turn', itemId: 'item' }
  expect(validNotification('item/started', {
    ...base, item: { id: 'command', type: 'commandExecution', command: 'echo example' },
  })).toBe(true)
  expect(validNotification('item/started', {
    ...base, item: { id: 'file', type: 'fileChange', changes: [{ path: 'file', kind: { type: 'update' } }] },
  })).toBe(true)
  expect(validNotification('item/reasoning/summaryPartAdded', { ...base, summaryIndex: -1 })).toBe(false)
  expect(validNotification('item/reasoning/summaryTextDelta', { ...base, summaryIndex: 0, delta: [] })).toBe(false)
  expect(validNotification('turn/plan/updated', { ...base, plan: [{ step: 'Review', status: 'inProgress' }] })).toBe(true)
  expect(validNotification('turn/plan/updated', { ...base, plan: [{ step: 'Review', status: 'unknown' }] })).toBe(false)
  expect(validNotification('item/started', { ...base, item: { id: 'item', type: 'futureItem' } })).toBe(true)
})

test('passes exact code, command or diff text to the Clipboard API', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const text = '\t<tag> & literal\n  trailing whitespace  \n'
  expect(await copyText(text)).toBe(true)
  expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
})
