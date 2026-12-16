import type { Thread } from '../protocol/generated/v2/Thread.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import type { Turn } from '../protocol/generated/v2/Turn.ts'

export const threadIds = ['demo-test-failures', 'demo-release-notes'] as const
export const question = 'Summarize the changes.'
export const cwd = '/workspace/trail-notes'
export const createdAt = 1_780_315_200
export const project = {
  id: 'demo-trail-notes', name: 'Trail Notes', roots: [{ path: cwd }],
  metadata: {}, createdAt, updatedAt: createdAt + 180, recencyAt: createdAt + 180,
}
export const scriptedTurnId = 'demo-summary'
export const answerId = 'demo-summary-answer'
export const answerDeltas = [
  'The route filter now shows all trails when the search is blank.',
  '\n\nIt also trims whitespace before matching, so padded queries behave like ordinary searches.',
  '\n\nTwo regression tests cover those cases. The full test suite passed (9 tests).',
]

export function user(id: string, text: string): ThreadItem {
  return { type: 'userMessage', id, clientId: null, content: [{ type: 'text', text, text_elements: [] }] }
}

export function agent(id: string, text: string): ThreadItem {
  return { type: 'agentMessage', id, text, phase: 'final_answer', moderation: null,
    memoryCitation: null, delivery: null, questions: null }
}

function command(id: string, aggregatedOutput: string, exitCode: number): ThreadItem {
  return { type: 'commandExecution', id, cwd, command: 'npm test', aggregatedOutput, exitCode, durationMs: 530,
    status: exitCode ? 'failed' : 'completed', source: 'agent', processId: null, commandActions: [],
    pluginId: null, scriptPath: null }
}

function turn(id: string, startedAt: number, items: ThreadItem[]): Turn {
  return { id, rootTurnId: id, items, itemsView: 'full', status: 'completed', error: null,
    startedAt, completedAt: startedAt + 12, durationMs: 12_000 }
}

const testHistory = [
  turn('demo-investigate', createdAt, [
    user('demo-investigate-prompt', 'Why does the trail filter test fail for an empty search?'),
    command('demo-failing-test', [
      '> trail-notes@0.4.0 test',
      '> node --test',
      '',
      'not ok 3 - shows all trails when the search is blank',
      '  AssertionError: expected 3 trails, received 0',
      '  Expected: [Pine Loop, Lake Path, Ridge Walk]',
      '  Actual:   []',
      '',
      'Tests: 7 passed, 1 failed',
    ].join('\n'), 1),
    agent('demo-diagnosis', 'The filter treats an empty search as “match nothing,” but the trail list should be unfiltered until someone types a query. I reproduced the failure with all three sample trails.'),
  ]),
  turn('demo-fix', createdAt + 120, [
    user('demo-fix-prompt', 'Fix the filter and rerun the tests.'),
    command('demo-passing-test', [
      '> trail-notes@0.4.0 test',
      '> node --test',
      '',
      'ok 3 - shows all trails when the search is blank',
      'ok 4 - trims whitespace before matching a trail name',
      '',
      'Tests: 9 passed, 0 failed',
    ].join('\n'), 0),
    agent('demo-fix-explanation', 'I changed the filter to trim whitespace first and return the full list when the search is blank. Non-empty searches still match trail names as before.\n\nThe rerun passed all 9 tests, including the regression cases for blank and padded searches.'),
  ]),
]

const releaseHistory = [
  turn('demo-release', createdAt - 600, [
    user('demo-release-prompt', 'Draft short release notes for the Trail Notes map update.'),
    agent('demo-release-answer', '## Trail Notes 0.4\n\n- Saved maps now open on the last trail you viewed.\n'
      + '- Trail cards show distance and elevation gain together, using \\(1\\,\\mathrm{km} = 1{,}000\\,\\mathrm{m}\\) for distance conversion.\n'
      + '- Offline maps display when they were last updated.'),
  ]),
]

export function savedTurns(id: string): Turn[] {
  return id === threadIds[0] ? testHistory : releaseHistory
}

export function sampleThread(id: string, running = false): Thread {
  const first = id === threadIds[0]
  const [oldest] = savedTurns(id)
  const updatedAt = first ? project.updatedAt : oldest.completedAt!
  return {
    id, sessionId: id, name: first ? 'Investigating Test Failures' : 'Drafting Release Notes',
    preview: first ? 'Why does the trail filter test fail for an empty search?' : 'Draft short release notes for the Trail Notes map update.',
    cwd, createdAt: oldest.startedAt!, updatedAt, recencyAt: updatedAt,
    status: running ? { type: 'active', activeFlags: [] } : { type: 'idle' },
    canAcceptDirectInput: first, projectId: project.id, historyMode: 'paginated',
    modelProvider: 'demo', model: null, reasoningEffort: null, cliVersion: '0.171.0',
    originator: 'codex-webui-demo', source: 'appServer', ephemeral: false,
    environments: null, extra: null, forkedFromId: null, attachedToThreadId: null, parentThreadId: null,
    section: null, sectionEnteredAt: null, path: null, threadSource: null,
    agentNickname: null, agentRole: null, gitInfo: null, daybreakEnabled: null, turns: [],
  }
}
