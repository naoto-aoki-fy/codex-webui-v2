import { workspaceBasename } from '../codex/workspace-path.ts'

export function pageTitle(threadName?: string, cwd = '', platform = '') {
  return [threadName, threadName && workspaceBasename(cwd, platform), 'Codex WebUI'].filter(Boolean).join(' - ')
}
