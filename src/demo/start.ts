import { lexer } from 'marked'
import { AppState } from '../state/app.ts'
import { Preferences } from '../storage/preferences.ts'
import { mount } from '../ui/app.ts'
import { useLocalMarkdown } from '../ui/markdown-loader.ts'
import { question, threadIds } from './scenario.ts'
import { DemoTransport } from './transport.ts'

export function startDemo() {
  useLocalMarkdown(lexer)
  const app = new AppState(() => new DemoTransport(), new Preferences(undefined, true), 'demo', { threadIds, question })
  mount(app)
  void app.connect()
}
