import { visualizationNetwork } from '../fixtures/visualization-network.ts'
import { iconPath, openSidebarOptions, openListOptions, relatedThreadLink } from '../fixtures/browser.ts'
import { createHash } from 'node:crypto'
import { workspaceBasename } from '../../src/codex/workspace-path.ts'
import { animatedWebp } from '../fixtures/preview-images.ts'
import { replySqlite, replyToThreadCandidates, type CandidateRequest } from '../fixtures/thread-candidates.ts'
import { readFile } from 'node:fs/promises'
import { mockWorkspaceCommands } from '../fixtures/workspace-commands.ts'
import {
  expect, expectFavicon, markedBrowserBuild, markedHeaders, markedUrl, maskIconUrl, test,
  type BrowserContext, type Locator, type Page, type WebSocketRoute,
} from '../fixtures/browser.ts'

import { fastModel, model, modes, otherModel } from '../fixtures/composer.ts'

type Frame = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown }
type ForkOutcome = 'saved' | 'rejected' | 'uncertain'
type ForkTitleOutcome = 'saved' | 'rejected' | 'malformed'
type MathJaxWindow = Window & { MathJax: {
  typesetPromise(elements: HTMLElement[]): Promise<void>
  startup: { document: { getMathItemsWithin(elements: Element[]): unknown[] } }
} }

const mathJaxDirectory = /\/assets\/mathjax-4\.1\.3-[0-9a-f]{16}\//
const mathJaxStartup = /\/assets\/mathjax-4\.1\.3-[0-9a-f]{16}\/startup\.js$/
const mathJaxFont = /\/assets\/mathjax-4\.1\.3-[0-9a-f]{16}\/mathjax-newcm\/chtml\/woff2\/[^/]+\.woff2$/
const mermaidRenderer = /\/assets\/mermaid-12\.4\.1-[0-9a-f]{16}\/renderer\.html$/

async function optInToMermaid(page: Page) {
  await page.addInitScript(() => localStorage.setItem('codex-webui.v2.render-mermaid', 'on'))
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC', 'base64')
const imageUrl = `data:image/png;base64,${png.toString('base64')}`
const agent = (text: string) => ({ id: 'response', type: 'agentMessage', text })
const turn = (id: string, status: string, items: object[] = []) => ({ id, status, items, error: null })
const alpha = { id: 'alpha', name: 'Alpha', cwd: '/workspace/alpha', createdAt: 2, status: { type: 'idle' } }
const beta = { ...alpha, id: 'beta', name: 'Beta', cwd: '/workspace/beta', createdAt: 1 }
const awaitingApproval = {
  ...beta, id: 'older-remote', name: 'Older Remote Thread', createdAt: 0,
  status: { type: 'active', activeFlags: ['waitingOnApproval'] },
}
const created = { ...alpha, id: 'new', name: null, cwd: '/workspace/new', createdAt: 3 }
const pinId = '01984de2-8f74-7c91-a3b2-5c5e937cf318'
const pin = { id: pinId, name: 'Pinned', appearance: null }
const gamma = { ...beta, id: 'gamma', name: 'Gamma', cwd: '/workspace/gamma' }
const pageOf = <T>(data: T[], nextCursor: string | null = null) => ({ data, nextCursor })

async function selectProjectsView(page: Page) {
  const options = page.locator('#history-options summary')
  await options.click()
  await page.getByRole('radio', { name: 'Projects', exact: true }).check()
  await options.click()
}

async function expectTablerIcon(control: Locator, name: string) {
  const icon = control.locator(':scope > .ui-icon[aria-hidden=true]')
  await expect(icon).toBeVisible()
  await expect(icon).toHaveCSS('mask-image', iconPath(name))
  await expect(icon).toHaveCSS('background-color', await icon.evaluate(node => getComputedStyle(node).color))
}

async function expectBottomTurnStatus(turn: Locator, name: string) {
  const status = turn.getByRole('heading', { name, exact: true })
  await expect(turn.locator(':scope > h3:last-child')).toHaveText(name)
  await expect(status).toBeVisible()
  await expect(status).toHaveCSS('text-align', 'center')
  const belowContent = await status.evaluate(heading => {
    const top = heading.getBoundingClientRect().top
    return Array.from(heading.parentElement!.children).every(child =>
      child === heading || !child.getClientRects().length || child.getBoundingClientRect().bottom < top)
  })
  expect(belowContent).toBe(true)
}

async function expectThreadPageButton(button: Locator, label: string, centered = false) {
  await expect(button).toHaveAttribute('title', label)
  await expect(button).toHaveAccessibleName(label)
  await expect(button).toHaveText('')
  await expect(button).toHaveCSS('border-top-width', '0px')
  await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expectTablerIcon(button, centered ? 'chevrons-down' : 'chevron-down')
  const alignment = await button.evaluate((node, centered) => {
    const container = node.parentElement!
    const containerBox = container.getBoundingClientRect()
    const buttonBox = node.getBoundingClientRect()
    const style = getComputedStyle(container)
    const left = containerBox.left + container.clientLeft + parseFloat(style.paddingLeft)
    const right = containerBox.left + container.clientLeft + container.clientWidth - parseFloat(style.paddingRight)
    return centered ? (buttonBox.left + buttonBox.right - left - right) / 2 : buttonBox.right - right
  }, centered)
  expect(Math.abs(alignment)).toBeLessThanOrEqual(1)
}

async function setVisibility(page: Page, state: DocumentVisibilityState) {
  await page.evaluate(state => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

async function expectCopyAfter(target: Locator, ...buttons: Locator[]) {
  await expect(target).toBeVisible()
  const targetNode = await target.elementHandle()
  const positions = []
  for (const button of buttons) {
    await expect(button).toBeVisible()
    const position = await button.evaluate((node, content) => {
      const target = content.getBoundingClientRect()
      const action = node.getBoundingClientRect()
      return {
        follows: !!(content.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING),
        top: action.top,
        left: action.left,
        right: action.right,
        targetBottom: target.bottom,
        targetRight: target.right,
      }
    }, targetNode)
    expect(position.follows).toBe(true)
    expect(position.top).toBeGreaterThanOrEqual(position.targetBottom - 1)
    positions.push(position)
  }
  for (const [index, action] of positions.entries()) {
    const next = positions[index + 1]
    if (!next || next.top > action.top + 1) expect(Math.abs(action.right - action.targetRight)).toBeLessThanOrEqual(1)
    else expect(action.right).toBeLessThan(next.left)
  }
  return positions.map(({ top }) => top)
}

async function installFixture(page: Page | BrowserContext, endpoint: string | RegExp = '**/codex/ws', remote = false, manage = false, projectsEnabled = false) {
  const commands = mockWorkspaceCommands()
  let workspaceFixtures = false
  const sockets: WebSocketRoute[] = []
  const closed: WebSocketRoute[] = []
  const frames: Frame[] = []
  const pendingResumes = new Map<string, () => void>()
  const responses = new Map<string, unknown>()
  let deferAlpha = false
  let rejectNextInitialize = false
  let nextInitialization: Promise<void> | undefined
  let rejectNextCatalog = false
  let advertisedModels: ReturnType<typeof model>[] | undefined
  const deferredDiscovery = new Set<string>()
  const failDiscovery = new Map<string, () => void>()
  let advertisedModes = remote ? [] : modes
  const inheritedPlanThreads = new Set<string>()
  let deferSteering = false
  let finishSteering: ((reject: boolean) => void) | undefined
  const remoteModel = model('Remote fixture', { isDefault: true })
  let disconnectSubmit = false
  let deferSubmit = false
  let releaseSubmit: (() => void) | undefined
  let releaseSearch: (() => void) | undefined
  let deferCreation = false
  let finishCreation: ((reject: boolean) => void) | undefined
  let extraWorkspaceDirectories = 0
  let longThreads: typeof alpha[] | undefined
  let sidebarPages: Map<string | null, ReturnType<typeof pageOf<typeof alpha>>> | undefined
  const descendants = new Map<string, object[]>()
  let nativeSidebar = false
  let folderListTail: string | undefined
  let recentItems: object[] | undefined
  let nextThreadPage: { match: (params: Record<string, unknown>) => boolean; release: Promise<boolean> } | undefined
  let forkHistory: ReturnType<typeof turn>[] | undefined
  const forkHistories = new Map<string, ReturnType<typeof turn>[]>()
  let forkMode: 'normal' | 'defer' | 'uncertain' = 'normal'
  let failForkItems = false
  let summarizeForkHistory = false
  let forkDestinationOverrides: { modelProvider?: string; projectId?: string; cwd?: string } = {}
  let pendingFork: ((outcome?: ForkOutcome) => void) | undefined
  let deferForkTitle = false
  const pendingForkTitles = new Map<string, (result: ForkTitleOutcome) => void>()
  let firstThread = remote
    ? { ...alpha, name: 'Remote Alpha' }
    : alpha

  const managed = new Map([alpha, beta, gamma].map(row => [row.id, {
    ...row, updatedAt: row.createdAt, name: row.name as string | null, section: null as typeof pin | null,
    projectId: projectsEnabled && row.id === 'alpha' ? 'project-a' : null as string | null,
  }]))
  const projects = [
    { id: 'project-b', name: 'Project B', roots: [{ path: '/workspace' }], metadata: {}, recencyAt: null },
    { id: 'project-a', name: 'Project A', roots: [{ path: '/workspace' }], metadata: {}, recencyAt: 3 },
  ]
  let projectListFailure = false
  let deferredDirectory: (() => void) | undefined
  const archivedIds = new Set(['gamma'])
  const pinnedIds: string[] = []
  const readStates: Record<string, { firstUnread: { type: 'threadStart' } | null; revision: string }> = {
    alpha: { firstUnread: { type: 'threadStart' }, revision: 'alpha-r1' },
    beta: { firstUnread: null, revision: 'beta-r1' },
  }
  let receiptRevision = 1

  function regularRows(archived: boolean) {
    return manage ? [...managed.values()].filter(row => archivedIds.has(row.id) === archived)
      : archived ? [] : longThreads ?? [firstThread, beta, ...(remote ? [awaitingApproval] : [])]
  }

  function send(socket: WebSocketRoute, data: object) { socket.send(JSON.stringify(data)) }
  function notify(method: string, params: object) { send(sockets.at(-1)!, { method, params }) }

  await page.routeWebSocket(endpoint, socket => {
    sockets.push(socket)
    socket.onClose(() => closed.push(socket))
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as Frame
      frames.push(frame)
      const threadId = String(frame.params?.threadId)
      const params = frame.params ?? {}
      const rejected = (code: number) => send(socket, { id: frame.id, error: { code, message: 'Fixture error' } })
      const held = frame.method === 'thread/list' && nextThreadPage?.match(params) ? nextThreadPage : undefined
      if (held) nextThreadPage = undefined
      const reply = (result: unknown) => {
        if (held) void held.release.then(fail => fail ? rejected(-32603) : send(socket, { id: frame.id, result }))
        else send(socket, { id: frame.id, result })
      }
      if (frame.method && deferredDiscovery.delete(frame.method)) {
        failDiscovery.set(frame.method, () => rejected(-32603))
        return
      }
      const projectIndex = projects.findIndex(project => project.id === params.projectId)
      const projectEvent = (projectId: string, changeType: string) => notify('project/changed', { projectId, changeType })
      switch (frame.method) {
        case 'initialize': {
          const initialize = () => reply({ userAgent: 'fixture/0.171.0', platformOs: 'linux', codexHome: '/codex-home' })
          if (rejectNextInitialize) {
            rejectNextInitialize = false
            rejected(-32603)
          } else if (nextInitialization) {
            void nextInitialization.then(initialize)
            nextInitialization = undefined
          } else initialize()
          break
        }
        case 'project/list': {
          const ordered = params.sortKey === 'recencyAt'
            ? [...projects].sort((a, b) => (b.recencyAt ?? -Infinity) - (a.recencyAt ?? -Infinity))
            : projects
          if (!projectsEnabled) rejected(-32601)
          else if (projectListFailure) { projectListFailure = false; rejected(-32603) }
          else if (params.cursor === 'next-project') reply(pageOf(ordered.slice(1)))
          else reply(pageOf(ordered.slice(0, 1), ordered.length > 1 ? 'next-project' : null))
          break
        }
        case 'project/read': reply({ project: projects[projectIndex] }); break
        case 'project/create': {
          const project = { id: 'project-created', name: String(params.name),
            roots: params.roots as typeof projects[number]['roots'], metadata: {}, recencyAt: null }
          projects.push(project)
          projectEvent(project.id, 'created')
          reply({ project })
          break
        }
        case 'project/update': {
          const project = projects[projectIndex]
          Object.assign(project, { ...params, projectId: undefined })
          projectEvent(project.id, 'updated')
          reply({ project })
          break
        }
        case 'project/move': {
          const [project] = projects.splice(projectIndex, 1)
          const before = projects.findIndex(row => row.id === params.beforeProjectId)
          projects.splice(before < 0 ? projects.length : before, 0, project)
          projectEvent(project.id, 'updated')
          reply({})
          break
        }
        case 'project/delete': {
          const [{ id }] = projects.splice(projectIndex, 1)
          for (const row of managed.values()) if (row.projectId === id) row.projectId = null
          projectEvent(id, 'deleted')
          reply({})
          break
        }
        case 'thread/metadata/update': {
          const thread = managed.get(threadId)!
          thread.projectId = String(params.projectId) || null
          notify('thread/project/updated', { threadId, projectId: thread.projectId })
          reply({ thread })
          break
        }
        case 'environment/info':
          if (projectsEnabled) reply({ cwd: 'file:///workspace' })
          else rejected(-32601)
          break
        case 'command/exec': {
          const command = params.command as string[]
          if (command[0] === 'python3' && command[3]?.includes('def sidebar_list(')) {
            const request = JSON.parse(command[4]) as CandidateRequest
            const commandFrame = { id: frame.id!, processId: String(params.processId) }
            if (!nativeSidebar && !folderListTail && (request.feature === 'ordinary' || request.feature === 'archived')) {
              replyToThreadCandidates(socket, commandFrame, request, regularRows(request.archived), readStates)
            } else replySqlite(socket, commandFrame, { status: 'unsupported' })
          } else commands.handle(socket, frame)
          break
        }
        case 'command/exec/write':
        case 'command/exec/terminate':
          commands.handle(socket, frame)
          break
        case 'fs/readDirectory':
          if (params.path === alpha.cwd) reply({ entries: [
            { fileName: 'assets', isDirectory: true, isFile: false },
            { fileName: 'space é.txt', isDirectory: false, isFile: true },
            { fileName: '<img src=x>.html', isDirectory: false, isFile: true },
            ...(workspaceFixtures ? [...commands.contents.keys()].map(fileName => ({ fileName, isDirectory: false, isFile: true })) : []),
          ] })
          else if (params.path === '/workspace/alpha/assets') reply({ entries: [] })
          else if (params.path === '/workspace/large') reply({ entries: Array.from({ length: 201 }, (_, index) => ({
            fileName: `file-${index}.txt`, isDirectory: false, isFile: true,
          })) })
          else if (params.path === '/workspace/alpha/denied') send(socket, {
            id: frame.id, error: { code: -32603, message: 'Permission denied (os error 13)' },
          })
          else if (params.path === '/workspace') reply({ entries: [
            { fileName: 'Team ü', isDirectory: true, isFile: false },
            { fileName: 'private', isDirectory: true, isFile: false },
            { fileName: 'ignored.txt', isDirectory: false, isFile: true },
            ...Array.from({ length: extraWorkspaceDirectories }, (_, index) => ({
              fileName: `Folder ${index + 1}`, isDirectory: true, isFile: false,
            })),
          ] })
          else if (params.path === '/workspace/Team ü') reply({ entries: [] })
          else if (params.path === '/slow') deferredDirectory = () => reply({
            entries: [{ fileName: 'Late directory', isDirectory: true, isFile: false }],
          })
          else rejected(-32603)
          break
        case 'modelProvider/list': rejected(-32601); break
        case 'model/list':
          if (rejectNextCatalog) {
            rejectNextCatalog = false
            send(socket, { id: frame.id, error: { code: -32603, message: 'Fixture failed' } })
          } else {
            reply(advertisedModels ? pageOf(advertisedModels) : remote ? pageOf([remoteModel]) : frame.params?.cursor === 'models-more'
              ? pageOf([otherModel]) : pageOf([fastModel], 'models-more'))
          }
          break
        case 'collaborationMode/list': reply({ data: advertisedModes }); break
        case 'experimentalFeature/list': reply(pageOf([{ name: 'fast_mode', enabled: !remote }])); break
        case 'threadSection/list': reply(pageOf(manage ? [pin] : [])); break
        case 'thread/list':
          if (params.ancestorThreadId) {
            reply(pageOf(descendants.get(String(params.ancestorThreadId)) ?? []))
            break
          }
          if (Array.isArray(params.includedThreadIds)) {
            const ids = params.includedThreadIds
            reply({ ...pageOf(regularRows(!!params.archived).filter(row => ids.includes(row.id))), readStates })
            break
          }
          if (sidebarPages && !params.archived && !params.sectionId && !params.searchTerm) {
            reply(sidebarPages.get(typeof params.cursor === 'string' ? params.cursor : null) ?? pageOf([]))
          } else if (manage) {
            const params = frame.params ?? {}
            const ids = params.ancestorThreadId ? [] : params.sectionId === pinId ? pinnedIds : [...managed.keys()]
            const data = ids.map(id => managed.get(id)!).filter(row =>
              archivedIds.has(row.id) === !!params.archived
              && (!Array.isArray(params.includedThreadIds) || params.includedThreadIds.includes(row.id))
              && (!Object.hasOwn(params, 'projectId') || row.projectId === params.projectId)
              && (!params.searchTerm || row.name?.includes(String(params.searchTerm))))
            if (params.sortKey === 'updated_at' || params.sortKey === 'created_at') {
              const field = params.sortKey === 'updated_at' ? 'updatedAt' : 'createdAt'
              const direction = params.sortDirection === 'asc' ? 1 : -1
              data.sort((a, b) => direction * (a[field] - b[field]))
            }
            if (folderListTail) {
              const ordinary = !params.archived && !params.sectionId && !params.searchTerm && !Object.hasOwn(params, 'projectId')
              const rows = ordinary
                ? data.filter(row => (row.id === folderListTail) === (params.cursor === 'folder-tail'))
                : data
              reply({ ...pageOf(rows, ordinary && !params.cursor ? 'folder-tail' : null), readStates })
              break
            }
            const size = 1
            const offset = params.cursor === 'page-two' ? size : Number(params.cursor ?? 0)
            const end = offset + size
            const next = data.length <= end ? null : offset === 0 ? 'page-two' : String(end)
            reply({ ...pageOf(data.slice(offset, end), next), readStates })
          } else if (longThreads) {
            reply(params.cursor === 'more' ? pageOf([gamma]) : pageOf(longThreads, 'more'))
          } else reply(params.cursor === 'more'
            ? pageOf(remote ? [beta, awaitingApproval] : [beta]) : pageOf([firstThread], 'more'))
          break
        case 'thread/search':
          reply(pageOf(!frame.params?.archived && frame.params?.searchTerm === 'message needle'
            ? [{ thread: managed.get('beta'), snippet: 'message needle' }] : []))
          break
        case 'thread/name/set': {
          const save = () => {
            const thread = managed.get(threadId)!
            thread.name = String(frame.params?.name).trim()
            reply({})
            notify('thread/name/updated', { threadId, threadName: thread.name })
          }
          if (deferForkTitle && forkHistories.has(threadId)) {
            pendingForkTitles.set(threadId, result => {
              if (result === 'saved') save()
              else if (result === 'rejected') rejected(-32603)
              else reply({ malformed: true })
            })
          } else save()
          break
        }
        case 'thread/section/move': {
          const thread = managed.get(threadId)!
          const pinned = frame.params?.sectionId === pinId
          thread.section = pinned ? pin : null
          if (pinned) pinnedIds.push(threadId)
          else pinnedIds.splice(pinnedIds.indexOf(threadId), 1)
          reply({})
          notify('thread/section/changed', { threadId, sectionId: thread.section?.id ?? null })
          break
        }
        case 'thread/archive':
          archivedIds.add(threadId)
          reply({})
          notify('thread/archived', { threadId })
          break
        case 'thread/unarchive':
          archivedIds.delete(threadId)
          reply({ thread: managed.get(threadId) })
          notify('thread/unarchived', { threadId })
          break
        case 'thread/readState/update': {
          if (frame.params?.expectedRevision !== readStates[threadId].revision) throw new Error('Stale fixture revision')
          const firstUnread = (params.operation as { type: string }).type === 'unread' ? { type: 'threadStart' as const } : null
          const readState = { firstUnread, revision: `${threadId}-r${++receiptRevision}` }
          readStates[threadId] = readState
          notify('thread/readState/changed', { threadId, readState })
          reply({ readState })
          break
        }
        case 'thread/loaded/list':
          reply(!remote ? pageOf([]) : frame.params?.cursor === 'loaded-more'
            ? pageOf([awaitingApproval.id]) : pageOf([firstThread.id], 'loaded-more'))
          break
        case 'thread/read':
          // A receipt refresh must not mask a missing composer update after history recovery.
          if (summarizeForkHistory && forkHistories.has(threadId)) { rejected(-32603); break }
          reply(manage ? { thread: managed.get(threadId), readState: readStates[threadId] ?? null }
            : { thread: threadId === awaitingApproval.id ? awaitingApproval : firstThread })
          break
        case 'fuzzyFileSearch': {
          const file = (path: string) => ({ root: (params.roots as string[])[0], path, file_name: path,
            match_type: 'file', score: 34, indices: null })
          if (params.query === 'old') releaseSearch = () => reply({ files: [file('old.txt')] })
          else reply({ files: [file('../outside.txt'), file('space é.txt')] })
          break
        }
        case 'fs/getMetadata':
          reply({ isDirectory: params.path === created.cwd || (projectsEnabled
            && (params.path === '/workspace' || params.path === '/workspace/Team ü')),
          isFile: typeof params.path === 'string' && /\.(txt|html|md|markdown|mdx)$/i.test(params.path),
          isSymlink: params.path === '/workspace/alpha/space é.txt', createdAtMs: 0, modifiedAtMs: 0 }); break
        case 'thread/start': {
          const thread = projectsEnabled ? { ...created, cwd: String(params.cwd), section: null,
            projectId: String(params.projectId ?? '') || null } : created
          const complete = (reject: boolean) => {
            if (reject) { rejected(-32602); return }
            if (projectsEnabled && 'projectId' in thread) managed.set(thread.id, { ...thread, updatedAt: thread.createdAt })
            reply({ thread, model: fastModel.model, reasoningEffort: 'medium' })
          }
          if (deferCreation) finishCreation = complete
          else complete(false)
          break
        }
        case 'thread/fork': {
          const source = managed.get(threadId)!
          const sourceHistory = forkHistories.get(threadId) ?? forkHistory
          const cutoff = params.lastTurnId === undefined ? 0
            : sourceHistory?.findIndex(turn => turn.id === params.lastTurnId)
          if (!sourceHistory || cutoff === undefined || cutoff < 0) { rejected(-32600); break }
          const id = `fork-${forkHistories.size + 1}`
          const thread = {
            ...source, id, name: `Conversation ${id}`, updatedAt: 10 + forkHistories.size,
            path: `/rollouts/${id}`, ephemeral: false, forkedFromId: threadId, section: null,
            canAcceptDirectInput: true, modelProvider: 'fixture-provider', status: { type: 'idle' as const },
            ...forkDestinationOverrides,
          }
          const finish = (outcome: ForkOutcome = 'saved') => {
            if (outcome === 'rejected') return rejected(-32602)
            forkHistories.set(id, sourceHistory.slice(cutoff))
            managed.set(id, thread)
            notify('thread/started', { thread })
            if (outcome === 'uncertain') rejected(-32603)
            else reply({ thread, model: fastModel.model, modelProvider: thread.modelProvider, reasoningEffort: 'medium' })
          }
          if (forkMode === 'defer') pendingFork = finish
          else finish(forkMode === 'uncertain' ? 'uncertain' : 'saved')
          break
        }
        case 'thread/resume': {
          if (manage && (!managed.has(threadId) || archivedIds.has(threadId))) {
            send(socket, { id: frame.id, error: { code: -32600, message: 'Fixture cannot resume this thread' } })
            break
          }
          const respond = () => reply({
            model: remote ? remoteModel.model : fastModel.model, reasoningEffort: 'medium',
            collaborationMode: { mode: inheritedPlanThreads.has(threadId) ? 'plan' : 'default' },
            thread: managed.get(threadId) && manage ? managed.get(threadId) : [firstThread, beta, awaitingApproval].find(thread => thread.id === threadId) ?? created,
            initialTurnsPage: forkHistories.has(threadId) ? pageOf(forkHistories.get(threadId)!)
              : threadId === 'alpha' && forkHistory ? pageOf(forkHistory)
              : threadId === 'alpha'
              ? pageOf([turn('recent', 'completed', recentItems ?? [
                agent(longThreads ? 'Recent history\n' + 'History line\n'.repeat(120) : 'Recent history'),
              ])], 'older')
              : threadId === 'new' ? pageOf([turn('live', 'interrupted', [agent('Streamed <b>text</b>')])])
                : pageOf([]),
          })
          if (threadId === 'alpha' && deferAlpha) pendingResumes.set(threadId, respond)
          else respond()
          if (remote && threadId === awaitingApproval.id) {
            send(socket, {
              id: 'approval', method: 'item/commandExecution/requestApproval',
              params: {
                threadId, turnId: 'recent', itemId: 'remote-command', command: 'remote pending command',
              },
            })
          }
          break
        }
        case 'thread/turns/list':
          if (manage && !managed.has(threadId)) {
            send(socket, { id: frame.id, error: { code: -32600, message: 'Fixture thread unavailable' } })
            break
          }
          const history = forkHistories.get(threadId)
          reply(pageOf(history && summarizeForkHistory && params.itemsView !== 'full'
            ? history.map(turn => ({ ...turn, itemsView: 'summary' }))
            : history ?? [turn('old', 'completed', [agent('Older history')])]))
          break
        case 'thread/items/list': {
          const saved = forkHistories.get(threadId)?.find(turn => turn.id === params.turnId)
          if (!saved || !summarizeForkHistory) { rejected(-32601); break }
          if (failForkItems) {
            failForkItems = false
            rejected(-32603)
          } else {
            reply(pageOf(saved.items.map(item => ({ item, turnId: saved.id, startedAtMs: null, completedAtMs: null }))))
          }
          break
        }
        case 'thread/goal/get': reply({ goal: null }); break
        case 'turn/start': {
          if (disconnectSubmit) {
            void socket.close({ code: 1011, reason: 'fixture disconnected during submit' })
            break
          }
          const start = () => {
            notify('turn/started', { threadId, turn: turn('live', 'inProgress') })
            notify('item/started', {
              threadId, turnId: 'live', item: { id: 'prompt', type: 'userMessage', content: frame.params?.input },
            })
            notify('item/started', { threadId, turnId: 'live', item: agent('') })
            notify('item/agentMessage/delta', {
              threadId, turnId: 'live', itemId: 'response', delta: 'Streamed ',
            })
            reply({ turn: turn('live', 'inProgress') })
          }
          if (deferSubmit) releaseSubmit = start
          else start()
          break
        }
        case 'turn/steer':
          if (deferSteering) {
            finishSteering = reject => {
              if (reject) send(socket, { id: frame.id, error: { code: -32600, message: 'Turn finished' } })
              else reply({ turnId: frame.params?.expectedTurnId })
            }
          } else reply({ turnId: frame.params?.expectedTurnId })
          break
        case 'turn/interrupt':
          notify('item/completed', {
            threadId, turnId: String(params.turnId), item: agent('Streamed <b>text</b>'),
          })
          notify('turn/completed', { threadId, turn: turn(String(params.turnId), 'interrupted') })
          reply({})
          break
        default:
          if (frame.id !== undefined) responses.set(String(frame.id), frame.result)
      }
    })
  })

  return {
    frames, sockets, closed, responses, notify, commands,
    useNativeSidebar() { nativeSidebar = true },
    setSidebarPages(pages: [string | null, ReturnType<typeof pageOf<typeof alpha>>][]) { sidebarPages = new Map(pages) },
    populateWorkspaceDirectories(count: number) { extraWorkspaceDirectories = count },
    enableWorkspaceCommands() { workspaceFixtures = true; commands.enable() },
    releaseDirectory() { deferredDirectory?.() },
    failProjectList() { projectListFailure = true },
    holdThreadPage(match: (params: Record<string, unknown>) => boolean) {
      const { promise, resolve } = Promise.withResolvers<boolean>()
      nextThreadPage = { match, release: promise }
      return (fail = false) => resolve(fail)
    },
    seedUnread(id: string) { readStates[id] = { firstUnread: { type: 'threadStart' }, revision: `${id}-r1` } },
    setThreadCwd(id: string, cwd: string) { managed.get(id)!.cwd = cwd },
    setSidebarLinkTargets(cwd: string, projectId: string) {
      managed.get('beta')!.cwd = cwd
      managed.set('no-directory', { ...managed.get('beta')!, id: 'no-directory', cwd: '' })
      projects[0].id = projectId
      projects[0].roots.push({ path: '/second root' })
    },
    assignSidebarThread(id: string, projectId: string) {
      managed.get(id)!.projectId = projectId
      notify('thread/project/updated', { threadId: id, projectId })
    },
    deferAlpha() { deferAlpha = true },
    failNextInitialize() { rejectNextInitialize = true },
    delayNextInitialize(until: Promise<void>) { nextInitialization = until },
    failNextCatalog() { rejectNextCatalog = true },
    deferDiscovery(method: string) { deferredDiscovery.add(method) },
    failDeferredDiscovery(method: string) { failDiscovery.get(method)!() },
    setModels(data: ReturnType<typeof model>[]) { advertisedModels = data },
    setModes(data: typeof modes) { advertisedModes = data },
    inheritPlan(threadId: string) { inheritedPlanThreads.add(threadId) },
    deferSteering() { deferSteering = true },
    releaseSteering() { finishSteering?.(false) },
    rejectSteering() { finishSteering?.(true) },
    releaseAlpha() { pendingResumes.get('alpha')?.() },
    deferSubmit() { deferSubmit = true },
    releaseSubmit() { releaseSubmit?.() },
    deferCreation() { deferCreation = true },
    releaseCreation() { finishCreation?.(false) },
    rejectCreation() { finishCreation?.(true) },
    releaseSearch() { releaseSearch?.() },
    disconnectSubmit() { disconnectSubmit = true },
    setRecentItems(items: object[]) { recentItems = items },
    setThreadMetadata(id: string, extras: object) { Object.assign(managed.get(id)!, extras) },
    setDescendants(id: string, rows: Array<{ id: string } & Record<string, unknown>>) {
      descendants.set(id, rows)
      for (const row of rows) managed.set(row.id, Object.assign({ ...managed.get('beta')! }, row))
    },
    setForkSourceTitle(title: string) { managed.get('alpha')!.name = title },
    setForkDestination(overrides: typeof forkDestinationOverrides) { forkDestinationOverrides = overrides },
    deferForkTitle() { deferForkTitle = true },
    finishForkTitle(result: ForkTitleOutcome, id = `fork-${forkHistories.size}`) { pendingForkTitles.get(id)!(result) },
    enableForks(mode: typeof forkMode = 'normal', planOnly = false) {
      forkMode = mode
      Object.assign(managed.get('alpha')!, {
        path: '/rollouts/alpha', modelProvider: 'fixture-provider', canAcceptDirectInput: true,
      })
      const reply = (id: string, text: string, phase: string) => ({ ...agent(text), id, phase })
      const full = (id: string, items: object[]) => ({ ...turn(id, 'completed', items), itemsView: 'full' })
      forkHistory = [
        full('later', [reply('later-answer', 'Later answer', 'final_answer'), { type: 'plan', id: 'plan', text: 'Later plan' }]),
        full('middle', [reply('commentary', 'Working on it', 'commentary'), reply('middle-answer', 'Middle answer', 'final_answer')]),
        full('first', [reply('first-answer', 'First answer', 'final_answer')]),
      ]
      if (planOnly) {
        forkHistory.splice(1, 0, full('plan-only', [{ type: 'plan', id: 'proposed', text: 'A plan to keep' }]))
        forkHistory.unshift(full('tools-only', [
          { id: 'cmd', type: 'commandExecution', command: 'echo saved', status: 'completed', aggregatedOutput: 'saved' },
          { id: 'patch', type: 'fileChange', status: 'completed', changes: [] },
        ]))
        forkHistory.push(turn('empty-failed', 'failed'), turn('empty-interrupted', 'interrupted'))
      }
    },
    setForkSourceActive(activeFlags: string[]) {
      const status = { type: 'active', activeFlags }
      Object.assign(managed.get('alpha')!, { status })
      notify('thread/status/changed', { threadId: 'alpha', status })
    },
    releaseFork(outcome?: ForkOutcome) { pendingFork?.(outcome) },
    failFirstForkItems() { summarizeForkHistory = true; failForkItems = true },
    populateSidebarViews() {
      const first = managed.get('alpha')!
      const modelProvider = 'fixture-provider'
      Object.assign(first, { cwd: '/workspace/a/repo', modelProvider, updatedAt: 30 })
      Object.assign(managed.get('beta')!, { name: 'Aardvark', cwd: '/workspace/b/repo', modelProvider, updatedAt: 25 })
      Object.assign(managed.get('gamma')!, { modelProvider })
      managed.set('pinned-sidebar', { ...first, id: 'pinned-sidebar', name: 'Pinned conversation', section: pin, updatedAt: 40 })
      managed.set('delta', { ...first, id: 'delta', name: 'Middle', updatedAt: 20 })
      readStates.delta = { firstUnread: { type: 'threadStart' }, revision: 'delta-r1' }
      managed.set('project-member', { ...first, id: 'project-member', name: 'Member', projectId: 'project-b', updatedAt: 10 })
      pinnedIds.push('pinned-sidebar')
    },
    prependOtherProviderPin() {
      const row = { ...alpha, id: 'first-other-pin', name: 'Other provider pin',
        section: pin, updatedAt: 50, projectId: null, modelProvider: 'other-provider' }
      managed.set(row.id, row)
      pinnedIds.unshift(row.id)
    },
    populateFolderLists() {
      for (const [prefix, cwd, count] of [
        ['A', '/workspace/a/repo', 12], ['B', '/workspace/b/repo', 6], ['Unknown', '', 6],
        ['Pinned', '/workspace/a/repo', 6], ['Archived', '/workspace/a/repo', 6],
      ] as const) {
        for (let index = 1; index <= count; index++) {
          const id = `folder-${prefix}-${index}`
          const section = prefix === 'Pinned' ? pin : null
          managed.set(id, { ...alpha, id, cwd, name: `Fixture ${prefix} ${index}`, updatedAt: 100 - index,
            createdAt: 100 - index, projectId: null, section })
          if (section) pinnedIds.push(id)
          if (prefix === 'Archived') archivedIds.add(id)
        }
      }
      folderListTail = 'folder-B-6'
    },
    populateLongLists() {
      firstThread = { ...alpha, name: 'Alpha ' + 'Long conversation title '.repeat(10) }
      longThreads = [
        firstThread, beta,
        ...Array.from({ length: 10 }, (_, i) => ({
          ...alpha, id: `thread-${i}`, name: `Thread ${i}`, createdAt: 10 + i,
          cwd: '/workspace/' + 'long-directory-name'.repeat(i * 3),
        })),
      ].sort((a, b) => b.createdAt - a.createdAt)
    },
    request(id: string, method: string, params: object) {
      send(sockets.at(-1)!, { id, method, params })
    },
  }
}

async function createEmptyThread(page: Page) {
  await page.getByRole('button', { name: 'Create new thread', exact: true }).click()
}

test('pins each sidebar control independently and restores them in menu order at 320px', { tag: ['@threads', '@mobile', '@persistence', '@connection'] }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const fixture = await installFixture(page)
  await page.goto('/')
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'connected')
  const sidebar = page.locator('#sidebar')
  const menu = sidebar.getByRole('group', { name: 'Sidebar options', exact: true })
  const trigger = sidebar.getByRole('button', { name: 'Sidebar options', exact: true })
  const pins = sidebar.locator('#sidebar-pins')
  const names = ['Search and Filters', 'New thread', 'Standby', 'Connection Status', 'Connection Settings', 'Reconnect']
  const keys = ['search', 'new', 'standby', 'status', 'settings', 'reconnect']
  const visiblePins = pins.locator('[data-sidebar-action]:visible')
  const pinnedNames = () => visiblePins.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))
  const pin = (name: string) => menu.getByRole('button', { name: 'Pin ' + name, exact: true })
  await expect(pins).toBeHidden()
  await expect(menu).toBeHidden()
  await expect(sidebar.locator('footer')).toHaveCount(0)
  const close = sidebar.getByRole('button', { name: 'Close threads' })
  expect((await close.boundingBox())!.x).toBeLessThan((await trigger.boundingBox())!.x)
  const scroll = sidebar.locator('.sidebar-scroll')
  const bottomGap = (await sidebar.boundingBox())!.height - (await scroll.boundingBox())!.height - (await sidebar.locator('.sidebar-header').boundingBox())!.height
  expect(bottomGap).toBeCloseTo(0)
  const initialBox = await trigger.boundingBox()
  const url = page.url()
  const frames = fixture.frames.length

  await trigger.press('Enter')
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(menu.locator('.sidebar-option-label')).toHaveText(names)
  await expect(menu.getByRole('button', { name: /^Pin /, pressed: false })).toHaveCount(6)
  await page.keyboard.press('Tab')
  await expect(menu.getByRole('button', { name: names[0], exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(pin(names[0])).toBeFocused()
  for (const [index, name] of [...names].reverse().entries()) {
    await pin(name).press('Space')
    await expect(pin(name)).toHaveAttribute('aria-pressed', 'true')
    await expect(pin(name).locator('.ui-icon')).toHaveCSS('mask-image', iconPath('pin-filled'))
    await expect(pin(name)).toBeFocused()
    await expect(menu).toBeVisible()
    expect(await pinnedNames()).toEqual(names.slice(names.length - index - 1))
  }
  await expect(page).toHaveURL(url)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('#history-search')).toBeHidden()
  await expect(page.locator('#standby-screen')).toBeHidden()
  expect(fixture.frames.slice(frames).filter(frame => ['initialize', 'thread/start', 'thread/list'].includes(frame.method ?? ''))).toEqual([])
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await expect(menu).toBeHidden()
  expect((await trigger.boundingBox())!.x).toBeCloseTo(initialBox!.x)
  expect(await pins.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)

  await close.focus()
  for (const key of keys) {
    await page.keyboard.press('Tab')
    const shortcut = pins.locator(`[data-sidebar-action="${key}"]`)
    await expect(shortcut).toBeFocused()
    await expect(shortcut).toBeInViewport({ ratio: 1 })
  }
  await page.keyboard.press('Tab')
  await expect(trigger).toBeFocused()
  await expect(trigger).toBeInViewport({ ratio: 1 })

  await page.reload()
  await expect(pins).toBeVisible()
  expect(await pinnedNames()).toEqual(names)
  await trigger.press('Space')
  for (const [index, name] of names.entries()) {
    await pin(name).click()
    await expect(pin(name)).toHaveAttribute('aria-pressed', 'false')
    expect(await pinnedNames()).toEqual(names.slice(index + 1))
  }
  await expect(menu).toBeVisible()
  await expect(pins).toBeHidden()
  await page.reload()
  await expect(pins).toBeHidden()
})

test('keeps menu and pinned sidebar controls synchronized through reconnect and uses both locations', { tag: ['@threads', '@connection', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.useNativeSidebar()
  await page.goto('/')
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'connected')
  const menu = await openSidebarOptions(page)
  const pins = page.getByRole('group', { name: 'Pinned sidebar controls' })
  const trigger = page.getByRole('button', { name: 'Sidebar options', exact: true })
  const names = ['Search and Filters', 'New thread', 'Standby', 'Connection Status', 'Connection Settings', 'Reconnect']
  for (const name of names) await menu.getByRole('button', { name: 'Pin ' + name, exact: true }).click()
  const states = [menu, pins].map(region => region.getByRole('status', { name: 'Connection Status', includeHidden: true }))
  const reconnect = [menu, pins].map(region => region.getByRole('button', { name: 'Reconnect', exact: true, includeHidden: true }))
  const newThread = [menu, pins].map(region => region.getByRole('link', { name: 'New thread', exact: true, includeHidden: true }))
  async function check(state: string, label: string, icon: string) {
    for (const status of states) {
      await expect(status).toHaveAttribute('data-state', state)
      await expect(status).toHaveAttribute('title', label)
      await expect(status.locator('.connection-state-label')).toHaveText(label)
      await expect(status.locator('.ui-icon')).toHaveCSS('mask-image', iconPath(icon))
    }
    for (const action of newThread) await expect(action).toHaveAttribute('aria-disabled', String(state !== 'connected'))
    for (const action of reconnect) {
      if (state === 'connecting') await expect(action).toBeDisabled()
      else await expect(action).toBeEnabled()
    }
  }
  await check('connected', 'Connected', 'cloud-check')
  await fixture.sockets.at(-1)!.close({ code: 1011 })
  await check('disconnected', 'Disconnected', 'cloud-off')
  await trigger.press('Escape')
  const listOptions = await openListOptions(page)
  const refresh = listOptions.locator('#refresh-thread-list')
  await expect(refresh).toBeDisabled()
  await openSidebarOptions(page)
  const initialization = Promise.withResolvers<void>()
  fixture.delayNextInitialize(initialization.promise)
  await reconnect[1]!.press('Enter')
  await check('connecting', 'Connecting…', 'clock')
  initialization.resolve()
  await check('connected', 'Connected', 'cloud-check')
  await openListOptions(page)
  const requests = () => fixture.frames.filter(frame => frame.method === 'thread/list')
  const before = requests().length
  await refresh.press('Enter')
  await expect.poll(() => requests().length).toBeGreaterThan(before)
  await expect(listOptions.locator('summary')).toBeFocused()
  await expect(refresh).toBeHidden()
  const search = pins.getByRole('button', { name: names[0], exact: true })
  await search.press('Enter')
  await expect(menu.locator('#toggle-thread-search')).toHaveAttribute('aria-expanded', 'true')
  await expect(search).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('searchbox', { name: 'Search threads' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(search).toBeFocused()
  await pins.getByRole('button', { name: 'Standby', exact: true }).press('Enter')
  await page.getByRole('button', { name: 'Resume', exact: true }).press('Enter')
  await expect(pins.getByRole('button', { name: 'Standby', exact: true })).toBeFocused()
  await pins.getByRole('button', { name: 'Connection Settings', exact: true }).press('Enter')
  await page.getByRole('button', { name: 'Close settings', exact: true }).click()
  await trigger.click()
  await expect(menu).toBeVisible()
  await newThread[1]!.press('Enter')
  await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeVisible()
  await expect(menu).toBeHidden()
})

test('switches servers, restores endpoint-specific drafts and recovers from a failed URL', { tag: ['@connection', '@composer', '@persistence', '@threads', '@approvals-subagents'] }, async ({ page, baseURL }) => {
  const defaultEndpoint = new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href
  const remoteEndpoint = 'wss://pc.example.test/codex/ws'
  const failedEndpoint = 'wss://unreachable.example.test/codex/ws'
  const local = await installFixture(page, defaultEndpoint)
  const remote = await installFixture(page, remoteEndpoint, true)
  await page.routeWebSocket(failedEndpoint, socket => socket.close({ code: 1011 }))
  await page.addInitScript(() => {
    // Seed the preference keys used before Connection Settings existed.
    if (localStorage.getItem('seeded')) return
    localStorage.setItem('seeded', 'true')
    localStorage.setItem('codex-webui.v2.selected', 'alpha')
    localStorage.setItem('codex-webui.v2.draft.alpha', 'Legacy local draft')
  })

  const status = page.locator('#status .connection-state-label')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const url = page.getByLabel('WebSocket URL')
  const save = page.getByRole('button', { name: 'Save and Connect' })
  const settings = page.getByRole('button', { name: 'Connection Settings', exact: true })
  const destination = page.locator('#connection-endpoint')
  const dialog = page.getByRole('dialog', { name: 'Connection Settings' })
  const approvals = page.getByRole('region', { name: 'Pending approvals' })

  await page.goto('/')
  await expect(status).toHaveText('Connected')
  await expect(page.getByRole('heading', { name: 'Alpha', exact: true })).toBeVisible()
  await expect(draft).toHaveValue('Legacy local draft')
  local.request('approval', 'item/commandExecution/requestApproval', {
    threadId: 'alpha', turnId: 'recent', itemId: 'old-command', command: 'local pending command',
  })
  await expect(approvals).toContainText('local pending command')
  await page.locator('#approval-dialog').getByRole('button', { name: 'Close' }).click()

  await openSidebarOptions(page)
  await settings.click()
  await expect(destination).toHaveText(defaultEndpoint)
  for (const [invalid, reason] of [
    ['/codex/ws', 'absolute URL'],
    ['https://pc.example.test/codex/ws', 'absolute URL'],
    ['ws:///codex/ws', 'absolute URL'],
    ['ws://pc.example.test:99999/codex/ws', 'invalid hostname, port, or address'],
    ['wss://pc.example.test/codex/ws#', 'cannot contain a fragment'],
    ['wss://user:password@pc.example.test/codex/ws', 'cannot contain a username or password'],
  ]) {
    await url.fill(invalid)
    await save.click()
    await expect(dialog.getByRole('alert')).toContainText(reason)
    await expect(url).toHaveAttribute('aria-invalid', 'true')
    await expect(destination).toHaveText(defaultEndpoint)
  }

  await url.fill(`  ${remoteEndpoint}  `)
  await save.click()
  await expect.poll(() => local.closed.length).toBe(1)
  await expect(approvals).toContainText('remote pending command')
  await expect(approvals).not.toContainText('local pending command')
  expect(remote.frames.some(frame => frame.method === 'thread/list' && frame.params?.cursor === 'more')).toBe(false)
  expect(remote.frames.filter(frame => frame.method === 'thread/resume').map(frame => frame.params?.threadId))
    .toEqual([awaitingApproval.id])
  await expect(page.getByRole('heading', { name: 'Conversation' })).toBeVisible()
  await expect(draft).toBeDisabled()
  await page.getByRole('link', { name: /^(?:Unread )?Remote Alpha/ }).click()
  await expect(draft).toHaveValue('')
  await draft.fill('Remote draft for the same thread ID')

  await page.reload()
  await expect(status).toHaveText('Connected')
  await expect(page.getByRole('heading', { name: 'Remote Alpha' })).toBeVisible()
  await expect(draft).toHaveValue('Remote draft for the same thread ID')
  expect(remote.sockets).toHaveLength(2)
  expect(local.sockets).toHaveLength(1)

  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect(status).toHaveText('Connected')
  expect(remote.sockets).toHaveLength(3)

  await openSidebarOptions(page)
  await settings.click()
  await expect(destination).toHaveText(remoteEndpoint)
  await expect(url).toHaveValue(remoteEndpoint)
  await url.fill(failedEndpoint)
  await save.click()
  await expect(status).toHaveText('Disconnected')
  await openSidebarOptions(page)
  await settings.click()
  await expect(destination).toHaveText(failedEndpoint)
  await url.fill(remoteEndpoint)
  await save.click()
  await expect(status).toHaveText('Connected')
  await expect(draft).toHaveValue('Remote draft for the same thread ID')

  await openSidebarOptions(page)
  await settings.click()
  await url.fill('')
  await save.click()
  await expect(status).toHaveText('Connected')
  await expect(page.getByRole('heading', { name: 'Alpha', exact: true })).toBeVisible()
  await expect(draft).toHaveValue('Legacy local draft')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Alpha', exact: true })).toBeVisible()
  await expect(draft).toHaveValue('Legacy local draft')
  expect(local.sockets).toHaveLength(3)
})

test('creates, streams, handles both approvals, interrupts and restores the thread', { tag: ['@composer', '@approvals-subagents', '@history', '@protocol', '@threads'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
  await page.getByLabel('Working directory on the App Server host').fill(created.cwd)
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Hello from the browser')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.locator('[data-type=userMessage] .markdown')).toHaveText('Hello from the browser')
  const message = page.locator('[data-type=agentMessage] .markdown')
  await expect(message).toHaveText('Streamed')
  const live = page.locator('[data-turn-id=live]')
  await expectBottomTurnStatus(live, 'Running')
  await message.evaluate(node => node.dataset.sameNode = 'yes')
  fixture.notify('item/agentMessage/delta', {
    threadId: 'new', turnId: 'live', itemId: 'response', delta: '<b>text</b>',
  })
  await expect(message).toHaveText('Streamed <b>text</b>')
  await expect(message).toHaveAttribute('data-same-node', 'yes')
  await expect(message.locator('b')).toHaveCount(0)

  const base = { threadId: 'new', turnId: 'live' }
  fixture.request('command', 'item/commandExecution/requestApproval', {
    ...base, itemId: 'cmd', kind: 'command', command: 'echo fixture',
    availableDecisions: ['accept', 'decline'],
  })
  await expect(page.locator('#approval-dialog')).toContainText('echo fixture')
  await page.locator('#approval-dialog').getByRole('button', { name: 'Close' }).click()
  expect(fixture.responses.size).toBe(0)
  await page.getByRole('button', { name: 'Approve once' }).click()
  await expect.poll(() => fixture.responses.get('command')).toEqual({ decision: 'accept' })

  const command = { id: 'cmd', type: 'commandExecution', command: 'echo fixture', status: 'inProgress' }
  fixture.notify('item/started', { ...base, item: command })
  fixture.notify('item/commandExecution/outputDelta', { ...base, itemId: 'cmd', delta: 'fixture output' })
  const execution = page.locator('[data-type=commandExecution]')
  const details = execution.locator('details')
  const summary = details.locator('summary')
  await expect(details).not.toHaveAttribute('open')
  await expectTablerIcon(summary.locator('.execution-status'), 'clock')
  await expect(summary.locator('.icon-disclosure')).toHaveCSS('mask-image', iconPath('chevron-right'))
  await summary.press('Enter')
  await expect(details).toHaveAttribute('open')
  await expect(summary.locator('.icon-disclosure')).toHaveCSS('mask-image', iconPath('chevron-down'))
  await expect(execution.getByLabel('Command output', { exact: true })).toHaveText('fixture output')
  fixture.notify('item/completed', {
    ...base, item: { ...command, status: 'completed', aggregatedOutput: 'fixture output', exitCode: 0 },
  })
  await expect(execution.getByText('Exit code 0', { exact: true })).toBeVisible()
  await expect(details).toHaveAttribute('open')
  await expectTablerIcon(summary.locator('.execution-status'), 'check')
  await expect(summary).toContainText('Completed')

  fixture.notify('item/started', {
    ...base, item: {
      id: 'edit', type: 'fileChange', status: 'inProgress',
      changes: [{ path: '/workspace/new/note.txt', kind: { type: 'add' }, diff: '+hello' }],
    },
  })
  fixture.request('file', 'item/fileChange/requestApproval', { ...base, itemId: 'edit' })
  await expect(page.locator('#approval-dialog')).toContainText('/workspace/new/note.txt')
  await page.locator('#approval-dialog').getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('region', { name: 'Pending approvals' }).getByText('/workspace/new/note.txt')).toBeVisible()
  await page.getByRole('button', { name: 'Decline' }).click()
  await expect.poll(() => fixture.responses.get('file')).toEqual({ decision: 'decline' })

  await expectBottomTurnStatus(live, 'Running')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expectBottomTurnStatus(live, 'Interrupted')
  await draft.fill('Draft after interruption')
  await page.reload()
  await expect(message).toHaveText('Streamed <b>text</b>')
  await expect(draft).toHaveValue('Draft after interruption')
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
})

test('places terminal turn status at the end and exposes Completed only to screen readers', { tag: '@history' }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#draft')).toBeEnabled()
  const complete = page.locator('[data-turn-id=complete]')
  fixture.notify('turn/started', { threadId: 'alpha', turn: turn('complete', 'inProgress', [agent('Final reply')]) })
  await expectBottomTurnStatus(complete, 'Running')
  fixture.notify('turn/completed', { threadId: 'alpha', turn: turn('complete', 'completed', [agent('Final reply')]) })
  const status = complete.locator(':scope > h3:last-child')
  await expect(status).toHaveText('Completed')
  await expect(status).toHaveCSS('position', 'absolute')
  await expect(status).toHaveCSS('clip-path', 'inset(50%)')
  expect(await complete.ariaSnapshot()).toContain('- heading "Completed" [level=3]')

  fixture.notify('turn/completed', { threadId: 'alpha', turn: turn('failed', 'failed', [agent('Partial reply')]) })
  const failed = page.locator('[data-turn-id=failed]')
  await expect(failed.getByText('Partial reply')).toBeVisible()
  await expectBottomTurnStatus(failed, 'Failed')
})

test('paginates native history and ignores a delayed resume after switching threads', { tag: ['@history', '@threads', '@protocol', '@smoke'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.deferAlpha()
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect.poll(() => fixture.frames.some(frame => frame.method === 'thread/resume')).toBe(true)
  await page.getByRole('link', { name: /Beta/ }).click()
  await expect(page.getByRole('heading', { name: 'Beta', exact: true })).toBeVisible()
  fixture.releaseAlpha()
  await expect(page.getByText('Recent history')).toHaveCount(0)
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  await page.getByRole('button', { name: 'Load older turns' }).click()
  await expect(page.locator('[data-type=agentMessage] .markdown')).toHaveText(['Older history', 'Recent history'])
})

test('retains two native sidebar pages on reconnect and updates them on the first list notification', { tag: ['@threads', '@connection', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.useNativeSidebar()
  const oldRows = Array.from({ length: 16 }, (_, index) => ({ ...alpha, id: `range-${index}`,
    name: `Range ${index}`, createdAt: 40 - index }))
  fixture.setSidebarPages([[null, pageOf(oldRows, 'older')], ['older', pageOf([alpha, beta], 'old-tail')]])
  const lists = () => fixture.frames.filter(frame => frame.method === 'thread/list' && !frame.params?.includedThreadIds)
  await page.setViewportSize({ width: 1200, height: 480 })
  await page.goto('/#/thread/alpha')
  await selectProjectsView(page)
  const rows = page.locator('#threads .thread-row')
  const more = page.getByRole('button', { name: 'More threads', exact: true })
  await more.click()
  await expect(rows).toHaveCount(18)
  const link = page.locator('[data-thread-id=range-6]')
  const original = (await link.elementHandle())!
  const originalRow = (await link.locator('..').elementHandle())!
  await page.getByRole('textbox', { name: 'Message' }).fill('Open thread draft')
  const sidebar = page.locator('.sidebar-scroll')
  await link.evaluate(node => node.scrollIntoView({ block: 'start' }))
  const initialOffset = await link.evaluate(node => node.getBoundingClientRect().top)
  const count = lists().length
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).evaluate((node: HTMLButtonElement) => node.click())
  await link.evaluate((node: HTMLElement) => node.focus({ preventScroll: true }))
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await expect(page.locator('#thread-list-feedback')).toContainText('may have changed')
  await expect(rows).toHaveCount(18)
  expect(lists()).toHaveLength(count)
  expect(await sidebar.evaluate(node => node.scrollTop)).toBeGreaterThan(0)

  const added = { ...alpha, id: 'new-range', name: 'New top row', createdAt: 100 }
  const bumped = { ...oldRows[2], createdAt: 80 }
  fixture.setSidebarPages([[null, pageOf([added, bumped, ...oldRows.filter(row => row.id !== bumped.id)], 'newer')],
    ['newer', pageOf([beta], 'new-tail')], ['new-tail', pageOf([gamma])]])
  const releaseSecond = fixture.holdThreadPage(params => params.cursor === 'newer')
  fixture.notify('item/started', { threadId: 'alpha', turnId: 'stream', item: { ...agent(''), id: 'reply' } })
  fixture.notify('item/agentMessage/delta', { threadId: 'alpha', turnId: 'stream', itemId: 'reply', delta: 'Streaming' })
  await expect(page.getByText('Streaming', { exact: true })).toBeVisible()
  expect(lists()).toHaveLength(count)
  fixture.notify('thread/status/changed', { threadId: 'range-6', status: { type: 'active', activeFlags: [] } })
  await expect.poll(() => lists().slice(count).map(frame => frame.params?.cursor)).toEqual([null, 'newer'])
  await expect(page.getByText('New top row', { exact: true })).toHaveCount(0)
  await page.locator('#refresh-thread-list').evaluate((node: HTMLButtonElement) => node.click())
  fixture.notify('thread/name/updated', { threadId: 'range-6', threadName: 'Renamed during update' })
  fixture.notify('thread/deleted', { threadId: 'range-8' })
  await expect(link).toContainText('Renamed during update')
  releaseSecond()
  await expect(page.getByText('New top row', { exact: true })).toBeVisible()
  await expect(rows.nth(1)).toContainText('Range 2')
  await expect(page.locator('[data-thread-id=range-8], [data-thread-id=alpha]')).toHaveCount(0)
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Open thread draft')
  await expect(link).toBeFocused()
  expect(await link.evaluate((node, saved) => node === saved, original)).toBe(true)
  expect(await link.locator('..').evaluate((node, saved) => node === saved, originalRow)).toBe(true)
  expect(Math.abs(await link.evaluate(node => node.getBoundingClientRect().top) - initialOffset)).toBeLessThan(3)
  expect(lists()).toHaveLength(count + 2)
  await more.click()
  await expect.poll(() => lists().at(-1)?.params?.cursor).toBe('new-tail')
})

test('keeps both native sidebar pages on refresh failure and retires a pending refresh on destination change', { tag: ['@threads', '@connection', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.useNativeSidebar()
  const remoteEndpoint = 'wss://sidebar-refresh.example.test/codex/ws'
  await installFixture(page, remoteEndpoint, true)
  const refresh = page.getByRole('button', { name: 'Refresh list', exact: true })
  const lists = () => fixture.frames.filter(frame => frame.method === 'thread/list' && !frame.params?.includedThreadIds)
  await page.goto('/')
  await page.getByRole('button', { name: 'More threads', exact: true }).click()
  await expect(page.locator('[data-thread-id=beta]')).toBeVisible()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect(page.locator('#thread-list-feedback')).toContainText('may have changed')
  await openListOptions(page)
  await expect(refresh).toBeEnabled()
  await page.locator('[data-action-thread=beta]').click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Rename', exact: true })).toHaveCount(0)
  await page.locator('#thread-actions-dialog').getByRole('button', { name: 'Close', exact: true }).click()
  const newRow = { ...alpha, id: 'new-local', name: 'New local row' }
  fixture.setSidebarPages([[null, pageOf([newRow], 'next')], ['next', pageOf([beta])]])
  const failSecond = fixture.holdThreadPage(params => params.cursor === 'next')
  const before = lists().length
  await openListOptions(page)
  await refresh.click()
  await expect.poll(() => lists().length).toBe(before + 2)
  fixture.notify('thread/name/updated', { threadId: 'beta', threadName: 'Renamed Beta' })
  failSecond(true)
  await expect(page.locator('#thread-list-feedback')).toContainText('Could not load threads')
  await expect(page.locator('[data-thread-id=alpha]')).toBeVisible()
  await expect(page.locator('[data-thread-id=beta]')).toContainText('Renamed Beta')
  await expect(page.locator('[data-thread-id=new-local]')).toHaveCount(0)
  fixture.notify('thread/name/updated', { threadId: 'beta', threadName: 'Still renamed' })
  await expect(page.locator('[data-thread-id=beta]')).toContainText('Still renamed')
  expect(lists()).toHaveLength(before + 2)

  const release = fixture.holdThreadPage(params => params.cursor === 'next')
  await page.getByRole('button', { name: 'Update list', exact: true }).click()
  await expect.poll(() => lists().length).toBe(before + 4)
  await fixture.sockets.at(-1)!.close({ code: 1011 })
  await expect(page.locator('#status .connection-state-label')).toHaveText('Disconnected')
  release()
  await expect(page.locator('[data-thread-id=new-local]')).toHaveCount(0)
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await page.getByLabel('WebSocket URL').fill(remoteEndpoint)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.getByRole('link', { name: /Remote Alpha/ })).toBeVisible()
  await expect(page.getByText('Still renamed', { exact: true })).toHaveCount(0)
  await expect(page.locator('#thread-list-feedback')).toBeHidden()
})

test('refreshes only the visible search and discards an old query when the filter changes', { tag: ['@threads', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.useNativeSidebar()
  await page.goto('/')
  await expect(page.locator('[data-thread-id=alpha]')).toBeVisible()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  const search = page.getByRole('searchbox', { name: 'Search threads' })
  await search.fill('Alpha')
  await expect(page.locator('[data-thread-id=alpha]')).toBeVisible()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect(page.locator('#thread-list-feedback')).toContainText('may have changed')
  const before = fixture.frames.length
  const release = fixture.holdThreadPage(params => params.searchTerm === 'Alpha')
  await (await openListOptions(page)).getByRole('button', { name: 'Refresh list', exact: true }).click()
  await expect.poll(() => fixture.frames.slice(before).filter(frame => frame.method === 'thread/list')
    .map(frame => frame.params?.searchTerm)).toEqual(['Alpha'])
  await search.fill('Beta')
  await expect(page.locator('[data-thread-id=beta]')).toBeVisible()
  release()
  await expect(page.locator('[data-thread-id=alpha]')).toHaveCount(0)
  await search.fill('')
  await expect(page.locator('#thread-list-feedback')).toContainText('may have changed')
  await expect(page.locator('[data-thread-id=alpha]')).toBeVisible()
  expect(fixture.frames.slice(before).filter(frame => frame.method === 'thread/list').map(frame => frame.params?.searchTerm))
    .toEqual(['Alpha', 'Beta'])
})

test('restores an unconfirmed message and reconnects without replay on mobile', { tag: ['@composer', '@connection', '@history', '@persistence', '@mobile', '@protocol', '@smoke'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const fixture = await installFixture(page)
  fixture.disconnectSubmit()
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Message' })
  const text = 'Recover this draft\n'.repeat(20)
  await draft.fill(text)
  const expandedHeight = await draft.evaluate(node => node.clientHeight)
  await page.getByRole('button', { name: 'Send' }).click()
  const status = page.locator('#status .connection-state-label')
  await expect(status).toHaveText('Disconnected')
  await expect(draft).toHaveValue('')
  expect(await draft.evaluate(node => node.clientHeight)).toBeLessThan(expandedHeight)
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect(status).toHaveText('Connected')
  await page.keyboard.press('Escape')
  await expect(page.getByText('Recent history')).toBeVisible()
  await expect(draft).toHaveValue('')
  expect(await draft.evaluate(node => node.clientHeight)).toBeLessThan(expandedHeight)
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
  await page.reload()
  await expect(page.getByText('Recent history')).toBeVisible()
  await expect(draft).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
  const feedback = page.getByLabel('Conversation history', { exact: true }).locator('#thread-feedback')
  await feedback.getByRole('button', { name: 'I reviewed the history' }).click()
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
  await feedback.getByRole('button', { name: 'Restore to draft' }).click()
  await expect(draft).toHaveValue(text)
  expect(await draft.evaluate(node => node.clientHeight)).toBe(expandedHeight)
  await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled()
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
})

test('keeps a healthy socket and in-progress response across a tab return', { tag: ['@connection', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await page.getByRole('textbox', { name: 'Message' }).fill('Stream while switching tabs')
  await page.getByRole('button', { name: 'Send' }).click()
  const response = page.locator('[data-turn-id=live] [data-type=agentMessage] .markdown')
  await expect(response).toHaveText('Streamed')

  await setVisibility(page, 'hidden')
  fixture.notify('item/agentMessage/delta', {
    threadId: 'alpha', turnId: 'live', itemId: 'response', delta: 'while hidden ',
  })
  await setVisibility(page, 'visible')
  fixture.notify('item/agentMessage/delta', {
    threadId: 'alpha', turnId: 'live', itemId: 'response', delta: 'and after returning.',
  })
  await expect(response).toHaveText('Streamed while hidden and after returning.')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled()
  expect(fixture.sockets).toHaveLength(1)
})

test('reconnects after a tab return and restores history and approvals without replaying the uncertain send', { tag: ['@connection', '@history', '@approvals-subagents', '@composer', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', true)
  fixture.disconnectSubmit()
  await page.goto('/#/thread/alpha')
  const status = page.locator('#status .connection-state-label')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send' })
  const approvals = page.getByRole('region', { name: 'Pending approvals' })
  const text = 'Keep this unconfirmed draft'
  await expect(status).toHaveText('Connected')
  await expect(approvals).toContainText('remote pending command')
  await expect(page.locator('#approval-dialog')).toBeHidden()
  await draft.fill(text)
  await send.click()
  await expect(status).toHaveText('Disconnected')
  await expect(approvals).toBeHidden()
  fixture.setRecentItems([{ id: 'accepted-prompt', type: 'userMessage', content: [{ type: 'text', text }] },
    agent('Restored response to the unconfirmed send')])
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible')

  await expect(status).toHaveText('Connected')
  await expect(page.getByText('Restored response to the unconfirmed send')).toBeVisible()
  await expect(approvals).toContainText('remote pending command')
  await expect(draft).toHaveValue('')
  await page.getByRole('button', { name: 'Review stashed message' }).click()
  await expect(page.getByRole('dialog', { name: 'Send unconfirmed' })).toContainText(text)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByRole('button', { name: 'I reviewed the history' })).toBeVisible()
  await expect(send).toBeDisabled()
  expect(fixture.sockets).toHaveLength(2)
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
  expect(fixture.responses.size).toBe(0)
})

for (const choice of ['Insert at top', 'Replace current draft', 'Discard stashed message'] as const) {
  test(`recovers uploaded files and a separate next draft after reload with ${choice}`, { tag: ['@workspace', '@composer', '@persistence', '@protocol'] }, async ({ page }) => {
    const fixture = await installFixture(page, '**/codex/ws', false, true)
    fixture.enableWorkspaceCommands()
    fixture.deferSubmit()
    await page.goto('/#/thread/alpha')
    const draft = page.getByRole('textbox', { name: 'Message' })
    const send = page.getByRole('button', { name: 'Send', exact: true })
    const attachments = page.getByRole('region', { name: 'Draft attachments' })
    const upload = async (name: string) => {
      await page.locator('#general-attachment-input').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })
      await expect(attachments.getByText('Server path ready', { exact: true })).toBeVisible()
    }
    const requests = () => fixture.frames.filter(frame => frame.method === 'turn/start' || frame.method === 'turn/steer')
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await upload('sent.txt')
    await draft.fill('Sent body')
    await send.click()
    await expect.poll(() => requests().length).toBe(1)
    await expect(draft).toHaveValue('')
    await expect(attachments).toBeHidden()
    await draft.fill('Next body')
    await upload('next.txt')
    await fixture.sockets.at(-1)!.close({ code: 1011 })
    await expect(page.locator('#thread-status')).toContainText('Send unconfirmed')
    await page.reload()
    await expect(draft).toHaveValue('Next body')
    await expect(attachments).toContainText('next.txt')
    await expect(attachments).not.toContainText('sent.txt')
    const restore = page.getByRole('button', { name: 'Restore to draft', exact: true })
    const dialog = page.getByRole('dialog', { name: 'Send unconfirmed' })
    await restore.click()
    await expect(dialog).toContainText('Sent body')
    await expect(dialog).toContainText('sent.txt')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(draft).toHaveValue('Next body')
    await expect(attachments).toContainText('next.txt')
    await expect(restore).toBeVisible()
    await restore.click()
    await dialog.getByRole('button', { name: choice, exact: true }).click()
    const kept = choice === 'Insert at top' ? ['sent.txt', 'next.txt']
      : choice === 'Discard stashed message' ? ['next.txt'] : ['sent.txt']
    const expectedBody = choice === 'Insert at top' ? 'Sent body\n\nNext body'
      : choice === 'Discard stashed message' ? 'Next body' : 'Sent body'
    for (const reload of [false, true]) {
      if (reload) await page.reload()
      await expect(draft).toHaveValue(expectedBody)
      await expect.poll(() => attachments.getByRole('button', { name: /^Remove / }).evaluateAll(
        buttons => buttons.map(button => button.getAttribute('aria-label')))).toEqual(kept.map(name => `Remove ${name}`))
      await expect(restore).toBeHidden()
      await expect(send).toBeDisabled()
    }
    await page.getByRole('button', { name: 'I reviewed the history' }).click()
    expect(requests()).toHaveLength(1)
  })
}

test('keeps both image sets when inserting would exceed the attachment limit', { tag: ['@workspace', '@composer', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.deferSteering()
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  fixture.notify('turn/started', { threadId: 'alpha', turn: turn('live', 'inProgress') })
  const input = page.locator('#attachment-input')
  const attach = (prefix: string) => input.setInputFiles([1, 2, 3].map(index => ({
    name: `${prefix}-${index}.png`, mimeType: 'image/png', buffer: png,
  })))
  const steer = page.getByRole('button', { name: 'Steer', exact: true })
  const images = page.getByRole('region', { name: 'Draft attachments' }).getByRole('img')
  await attach('stashed')
  await expect(steer).toBeEnabled()
  await steer.click()
  await expect(images).toHaveCount(0)
  await expect.poll(() => fixture.frames.filter(frame => frame.method === 'turn/steer').length).toBe(1)
  await attach('next')
  await expect(images).toHaveCount(3)
  fixture.rejectSteering()
  await page.getByRole('button', { name: 'Restore to draft' }).click()
  const recovery = page.getByRole('dialog', { name: 'Send failed' })
  await expect(recovery).toContainText('stashed-1.png')
  await recovery.press('Escape')
  await expect(images).toHaveCount(3)
  await page.getByRole('button', { name: 'Restore to draft' }).click()
  await recovery.getByRole('button', { name: 'Insert at top' }).click()
  await expect(images).toHaveCount(6)
  await expect(page.locator('#attachment-status')).toContainText('Remove images to keep up to 4 images')
  await expect(steer).toBeDisabled()
  await page.getByRole('button', { name: 'Remove stashed-1.png' }).click()
  await page.getByRole('button', { name: 'Remove next-1.png' }).click()
  await expect(images).toHaveCount(4)
  await expect(steer).toBeEnabled()
  expect(fixture.frames.filter(frame => frame.method === 'turn/steer')).toHaveLength(1)
})

test('keeps the input and attachments when browser storage rejects the send', { tag: ['@workspace', '@composer', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await draft.fill('Preserve the input')
  await page.locator('#attachment-input').setInputFiles({ name: 'keep.png', mimeType: 'image/png', buffer: png })
  await expect(send).toBeEnabled()
  await page.evaluate(() => {
    Storage.prototype.setItem = () => { throw new DOMException('Fixture storage failure', 'QuotaExceededError') }
  })
  await send.click()
  await expect(page.locator('#error')).toContainText('Could not save the message in browser storage')
  await expect(draft).toHaveValue('Preserve the input')
  await expect(page.getByRole('region', { name: 'Draft attachments' })).toContainText('keep.png')
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
})

test('a delayed acknowledgment leaves the selected thread and both next drafts intact', { tag: ['@threads', '@composer', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  fixture.deferSubmit()
  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Alpha sent')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(draft).toHaveValue('')
  await draft.fill('Alpha next')
  await page.locator('#threads [data-thread-id=beta]').click()
  await expect(page.getByRole('heading', { name: 'Beta', exact: true })).toBeVisible()
  await draft.fill('Beta next')
  fixture.releaseSubmit()
  await expect(draft).toHaveValue('Beta next')
  await page.locator('#threads [data-thread-id=alpha]').click()
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeEnabled()
  await expect(draft).toHaveValue('Alpha next')
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
})

test('coalesces cached page restoration and visibility return in either event order', { tag: '@connection' }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  const status = page.locator('#status .connection-state-label')
  await expect(status).toHaveText('Connected')

  for (const [index, visibilityFirst] of [true, false].entries()) {
    await setVisibility(page, 'hidden')
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    await fixture.sockets.at(-1)!.close({ code: 1011 })
    await expect(status).toHaveText('Disconnected')
    await page.evaluate(visibilityFirst => {
      const show = () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      if (!visibilityFirst) show()
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
      if (visibilityFirst) show()
    }, visibilityFirst)
    await expect(status).toHaveText('Connected')
    expect(fixture.sockets).toHaveLength(index + 2)
  }
})

test('offers manual reconnect after a failed automatic attempt for a late disconnect', { tag: '@connection' }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  const status = page.locator('#status .connection-state-label')
  await expect(status).toHaveText('Connected')
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible')
  fixture.failNextInitialize()
  await fixture.sockets.at(-1)!.close({ code: 1011 })

  await expect(page.locator('#error')).toContainText('App Server initialization failed.')
  await expect(status).toHaveText('Disconnected')
  expect(fixture.sockets).toHaveLength(2)
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect(status).toHaveText('Connected')
  expect(fixture.sockets).toHaveLength(3)
})

test('coalesces streaming DOM updates and preserves the composer selection', { tag: ['@history', '@composer'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('A draft for later')
  await draft.evaluate(node => node.setSelectionRange(2, 7))
  const command = { threadId: 'alpha', turnId: 'running', itemId: 'command' }
  fixture.notify('item/started', {
    ...command, item: { id: 'command', type: 'commandExecution', command: 'fixture', status: 'inProgress' },
  })
  const execution = page.locator('[data-type=commandExecution]')
  await execution.locator('summary').click()
  await draft.focus()
  const output = execution.getByLabel('Command output', { exact: true })
  await expect(execution.getByLabel('Command', { exact: true })).toHaveText('fixture')
  await output.evaluate(node => {
    node.dataset.updates = '0'
    new MutationObserver(records => {
      node.dataset.updates = String(Number(node.dataset.updates) + records.length)
    }).observe(node, { characterData: true, subtree: true })
  })
  for (let i = 0; i < 120; i++) fixture.notify('item/commandExecution/outputDelta', { ...command, delta: 'a'.repeat(1024) })
  fixture.notify('item/commandExecution/outputDelta', { ...command, delta: 'last line' })
  await expect(output).toContainText('last line')
  await expect(execution).toContainText('Earlier command output omitted')
  expect(Number(await output.getAttribute('data-updates'))).toBeLessThan(121)
  expect((await output.textContent())!.length).toBeLessThan(66_000)
  await expect(draft).toBeFocused()
  expect(await draft.evaluate(node => [node.selectionStart, node.selectionEnd])).toEqual([2, 7])
})

test('requires file change details before accepting an approval', { tag: ['@approvals-subagents', '@history', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const params = { threadId: 'alpha', turnId: 'turn', itemId: 'patch' }
  fixture.request('file', 'item/fileChange/requestApproval', params)
  const approvals = page.getByRole('region', { name: 'Pending approvals' })
  await expect(approvals.getByRole('button', { name: 'Decline' })).toBeEnabled()
  await expect(approvals.getByRole('button', { name: 'Approve once' })).toHaveCount(0)
  fixture.notify('item/fileChange/patchUpdated', {
    ...params, changes: [{ path: 'fixture.txt', kind: { type: 'add' }, diff: '+fixture' }],
  })
  await expect(approvals).toContainText('fixture.txt')
  await expect(approvals.getByRole('button', { name: 'Approve once' })).toBeEnabled()
  fixture.notify('serverRequest/resolved', { threadId: 'alpha', requestId: 'file' })
  await expect(approvals).toBeHidden()
  expect(fixture.responses.size).toBe(0)
})

for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 760 }]) {
  test(`fits a 12-thread list and a compact conversation at ${viewport.width} × ${viewport.height}`, { tag: ['@threads', '@history', '@mobile'] }, async ({ page }) => {
    await page.setViewportSize(viewport)
    const fixture = await installFixture(page)
    fixture.populateLongLists()
    const readingParagraph = 'A quiet pause in the conversation.'
    const historyLines = 'History line\n\n'.repeat(60)
    fixture.setRecentItems([agent(`Recent history\n\n${historyLines}${readingParagraph}\n\n${historyLines}`)])
    await page.goto('/')
    await selectProjectsView(page)
    const sidebar = page.locator('.sidebar')
    const threadsHeading = sidebar.getByRole('heading', { name: 'Threads', exact: true })
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
    const search = sidebar.getByRole('searchbox', { name: 'Search threads' })
    const lastThread = sidebar.locator('[data-thread-id=beta]')
    const list = page.getByRole('navigation', { name: 'Threads' })
    const history = page.getByLabel('Conversation history')
    const paragraph = history.getByText(readingParagraph, { exact: true })
    const draft = page.getByRole('textbox', { name: 'Message' })
    const showThreads = page.getByRole('button', { name: 'Threads', exact: true })
    const alphaButton = list.locator('[data-thread-id=alpha]')

    async function expectNoHorizontalScroll(selectors: string) {
      const sizes = await page.locator(selectors).evaluateAll(nodes => nodes.map(
        node => ({ content: node.scrollWidth, width: node.clientWidth }),
      ))
      for (const { content, width } of sizes) expect(content).toBeLessThanOrEqual(width)
    }

    await expect(list.locator('[data-thread-id]')).toHaveCount(12)
    await expect(page.locator('main')).toHaveAttribute('inert', '')
    await expect(alphaButton.getByText(alpha.cwd)).toBeVisible()
    expect((await alphaButton.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    await expectNoHorizontalScroll('html, body, .layout, .sidebar, #threads')
    await expect(threadsHeading).toBeInViewport({ ratio: 1 })
    await expect(search).toBeInViewport({ ratio: 1 })
    const headingTop = (await threadsHeading.boundingBox())!.y
    const listTop = await sidebar.locator('.sidebar-scroll').evaluate(node => {
      node.scrollTop = node.scrollHeight
      return node.scrollTop
    })
    expect(listTop).toBeGreaterThan(0)
    expect((await threadsHeading.boundingBox())!.y).toBeCloseTo(headingTop - listTop)
    await expect(lastThread).toBeInViewport({ ratio: 1 })
    await expect(alphaButton).toBeInViewport({ ratio: 1 })

    await alphaButton.click()
    const title = page.getByRole('heading', { name: /^Alpha / })
    await expect(title).toBeFocused()
    await expect(history).toContainText('Recent history')
    await expect(list).toBeHidden()
    await expect(draft).toHaveValue('')
    const historyHeight = await history.evaluate(node => node.clientHeight)
    test.info().annotations.push({ type: 'history height', description: `${historyHeight}px` })
    expect(historyHeight).toBeGreaterThanOrEqual(240)
    expect(await title.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    await expectNoHorizontalScroll('html, body, .layout, main, .toolbar, #scroll, #composer')

    const text = 'Draft line\n'.repeat(25)
    await draft.fill(text)
    await paragraph.evaluate(node => node.scrollIntoView({ block: 'center' }))
    await expect(paragraph).toBeInViewport({ ratio: 1 })
    await page.setViewportSize({ ...viewport, height: 300 })
    await expect(page.getByRole('button', { name: 'Send' })).toBeInViewport({ ratio: 1 })
    await draft.blur()
    await page.setViewportSize(viewport)
    await expect(paragraph).toBeInViewport({ ratio: 1 })
    await showThreads.click()
    await expect(threadsHeading).toBeFocused()
    await expect(lastThread).toBeInViewport({ ratio: 1 })
    expect(await sidebar.locator('.sidebar-scroll').evaluate(node => node.scrollTop)).toBe(listTop)
    expect((await threadsHeading.boundingBox())!.y).toBeCloseTo(headingTop - listTop)
    await expect(lastThread).toBeInViewport({ ratio: 1 })
    fixture.notify('thread/name/updated', { threadId: 'thread-0', threadName: 'Updated thread' })
    await expect(list.getByRole('link', { name: /^Updated thread/ })).toBeVisible()
    fixture.notify('item/agentMessage/delta', {
      threadId: 'alpha', turnId: 'live-while-list-open', itemId: 'live-response', delta: 'While the list is open',
    })
    expect(await sidebar.locator('.sidebar-scroll').evaluate(node => node.scrollTop)).toBe(listTop)
    await alphaButton.click()
    await expect(history).toContainText('While the list is open')
    await expect(paragraph).toBeInViewport({ ratio: 1 })
    await expect(draft).toHaveValue(text)
    await expect(title).toBeFocused()

    await showThreads.click()
    await list.getByRole('link', { name: /^Beta / }).click()
    await expect(page.getByRole('heading', { name: 'Beta' })).toBeFocused()
    await expect(draft).toHaveValue('')
    await showThreads.click()
    await alphaButton.click()
    await expect(paragraph).toBeInViewport({ ratio: 1 })
    await page.reload()
    await expect(title).toBeVisible()
    await expect(list).toBeHidden()
    await expect(draft).toHaveValue(text)
    const { height, overflowing } = await draft.evaluate(node => ({
      height: node.getBoundingClientRect().height,
      overflowing: node.scrollHeight > node.clientHeight,
    }))
    expect(height).toBe(viewport.height / 4)
    expect(overflowing).toBe(true)

    await showThreads.click()
    await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
    const create = page.locator('#new-thread-settings')
    await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeFocused()
    await create.getByLabel(/Working directory/).fill('/missing-folder')
    await createEmptyThread(page)
    await expect(page.getByRole('form', { name: 'Composer' }).getByRole('alert')).toBeVisible()
    await create.getByLabel(/Working directory/).fill(created.cwd)
    await createEmptyThread(page)
    await expect(draft).toBeFocused()
    await expect(history).toBeVisible()
    await expect(draft).toHaveValue('')
  })
}

test('opens and dismisses the drawer without changing the selected conversation', { tag: ['@threads', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await installFixture(page)
  await page.goto('/#/thread/alpha')
  const toggle = page.getByRole('button', { name: 'Threads', exact: true })
  const sidebar = page.locator('#sidebar')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Keep this draft')
  await toggle.press('Enter')
  await expect(sidebar.getByRole('heading', { name: 'Threads' })).toBeFocused()
  await expect(sidebar).toHaveCSS('width', '320px')
  await expect(page.locator('main')).toHaveAttribute('inert', '')
  await page.keyboard.press('Escape')
  await expect(toggle).toBeFocused()
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await expect(draft).toHaveValue('Keep this draft')

  await toggle.press('Space')
  await page.locator('#sidebar-backdrop').click({ position: { x: 375, y: 200 } })
  await expect(toggle).toBeFocused()
  await toggle.press('Enter')
  await sidebar.locator('[data-thread-id=beta]').click()
  await expect(page.getByRole('heading', { name: 'Beta', exact: true })).toBeFocused()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page).toHaveURL(/#\/thread\/beta$/)
})

test('resizes the desktop sidebar and retains the width after a reload', { tag: ['@threads', '@persistence'] }, async ({ page }) => {
  await installFixture(page)
  await page.goto('/#/thread/alpha')
  const divider = page.getByRole('separator', { name: 'Resize sidebar' })
  const sidebar = page.locator('#sidebar')
  await expect(sidebar).toHaveCSS('width', '320px')
  await divider.press('ArrowRight')
  await expect(sidebar).toHaveCSS('width', '336px')
  const box = (await divider.boundingBox())!
  await page.mouse.move(box.x, 100)
  await page.mouse.down()
  await page.mouse.move(box.x + 40, 100)
  await page.mouse.up()
  await expect(sidebar).toHaveCSS('width', '376px')
  await page.getByRole('button', { name: 'Close threads' }).click()
  await expect(page.getByRole('button', { name: 'Threads', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(sidebar).toHaveCSS('width', '376px')
  await page.reload()
  await expect(divider).toHaveAttribute('aria-valuenow', '376')
})

test('preserves the draft through composer views and can stop with the editor hidden', { tag: ['@composer', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Start a turn')
  await page.getByRole('button', { name: 'Send' }).click()
  const steer = page.getByRole('button', { name: 'Steer', exact: true })
  await expect(steer).toBeVisible()
  await expect(steer).toHaveAttribute('title', 'Steer')
  await expect(steer).toHaveCSS('border-radius', '50%')
  await expectTablerIcon(steer, 'steering-wheel')
  await draft.fill('Follow-up draft')
  await page.getByRole('button', { name: 'Expand message input' }).click()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Follow-up draft')
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('Conversation history')).toBeVisible()
  await page.getByRole('button', { name: 'Hide message input' }).click()
  await expect(draft).toBeHidden()
  await expect(page.getByRole('button', { name: 'Show message input' })).toBeFocused()
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  await expect(stop).toBeInViewport({ ratio: 1 })
  const stopBox = (await stop.boundingBox())!
  const restoreBox = (await page.getByRole('button', { name: 'Show message input' }).boundingBox())!
  expect(restoreBox.x - (stopBox.x + stopBox.width)).toBeLessThan(10)
  await stop.click()
  await expect.poll(() => fixture.frames.filter(frame => frame.method === 'turn/interrupt').length).toBe(1)
  await page.getByRole('button', { name: 'Show message input' }).click()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Follow-up draft')
})

for (const width of [1280, 390]) {
  test(`floats the minimized Composer above the end of history and request panels at ${width}px`, { tag: ['@composer', '@history', '@approvals-subagents', '@threads', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 })
    const fixture = await installFixture(page)
    fixture.setRecentItems([agent(Array.from({ length: 70 }, (_, index) => `History paragraph ${index + 1}`).join('\n\n'))])
    await page.goto('/#/thread/alpha')
    const safeBottom = width < 768 ? 24 : 0
    if (safeBottom) {
      const chrome = await page.context().newCDPSession(page)
      await chrome.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: safeBottom } })
      await chrome.detach()
    }
    const main = page.getByRole('main')
    const history = page.getByLabel('Conversation history', { exact: true })
    const draft = page.getByRole('textbox', { name: 'Message' })
    const restore = page.getByRole('button', { name: 'Show message input' })
    const goal = history.locator('#thread-goal-summary')
    const status = history.locator('#thread-status')
    const middle = history.getByText('History paragraph 25', { exact: true })
    const last = history.getByText('History paragraph 70', { exact: true })
    const historyTop = () => history.evaluate(node => node.scrollTop)
    const paragraphTop = () => middle.evaluate(node => node.getBoundingClientRect().top)
    const rect = (locator: Locator) => locator.evaluate(node => node.getBoundingClientRect().toJSON())
    const scrollToEnd = () => history.evaluate(node => { node.scrollTop = node.scrollHeight })

    await expect(last).toBeVisible()
    await draft.fill('Draft over a long conversation')
    await middle.evaluate(node => node.scrollIntoView({ block: 'center' }))
    const oldHistoryTop = await historyTop()
    const oldParagraphTop = await paragraphTop()
    const oldBottom = (await rect(history)).bottom
    await page.getByRole('button', { name: 'Hide message input' }).click()
    await expect(draft).toBeHidden()
    await expect(restore).toBeFocused()
    expect(await historyTop()).toBe(oldHistoryTop)
    expect(await paragraphTop()).toBe(oldParagraphTop)
    expect((await rect(history)).bottom).toBeGreaterThan(oldBottom)
    expect((await rect(history)).bottom).toBeCloseTo((await rect(main)).bottom, 0)
    const initialButton = await rect(restore)
    expect((await rect(main)).right - initialButton.right).toBeLessThan(20)
    expect((await rect(history)).bottom - initialButton.bottom).toBeCloseTo(safeBottom + 10.4, 0)

    await scrollToEnd()
    await expect(last).toBeInViewport({ ratio: 1 })
    expect((await rect(last)).bottom).toBeLessThanOrEqual(initialButton.top)
    fixture.notify('thread/goal/updated', {
      threadId: 'alpha', turnId: null,
      goal: { threadId: 'alpha', objective: 'Keep the last content visible', status: 'active', tokenBudget: null,
        tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 },
    })
    await expect(goal).toHaveText('Goal · Active · Keep the last content visible')
    await expect(goal).toBeInViewport({ ratio: 1 })
    expect((await rect(goal)).bottom).toBeLessThanOrEqual(initialButton.top)

    fixture.notify('turn/started', { threadId: 'alpha', turn: turn('restore-overlay', 'inProgress') })
    const stop = page.getByRole('button', { name: 'Stop', exact: true })
    await expect(stop).toBeVisible()
    expect((await rect(stop)).right).toBeLessThanOrEqual((await rect(restore)).left)
    await expect(status).toHaveText('Turn running')
    await scrollToEnd()
    expect((await rect(status)).bottom).toBeLessThanOrEqual((await rect(restore)).top)

    fixture.request('overlay-approval', 'item/commandExecution/requestApproval', {
      threadId: 'alpha', turnId: 'restore-overlay', itemId: 'approval', command: 'echo fixture',
    })
    const approvalDialog = page.locator('#approval-dialog')
    await approvalDialog.getByRole('button', { name: 'Close' }).click()
    const approvals = page.locator(width < 768 ? '#approval-summary' : '#approvals')
    await expect(approvals).toBeVisible()
    expect((await rect(restore)).bottom).toBeLessThan((await rect(approvals)).top)

    fixture.request('overlay-question', 'item/tool/requestUserInput', {
      threadId: 'alpha', turnId: 'restore-overlay', itemId: 'question', isBlocking: true,
      questions: [{ id: 'q', header: 'Overlay question', question: 'Continue?', options: null, isOther: false, isSecret: false }],
    })
    const summary = page.locator('#user-input-summary')
    await page.locator('#user-input-dialog').getByRole('button', { name: 'Close' }).click()
    await expect(summary).toBeVisible()
    expect((await rect(restore)).bottom).toBeLessThan((await rect(summary)).top)
    await scrollToEnd()
    expect((await rect(status)).bottom).toBeLessThanOrEqual((await rect(restore)).top)

    await restore.click()
    await expect(restore).toBeHidden()
    await expect(draft).toBeFocused()
    await expect(draft).toHaveValue('Draft over a long conversation')
    expect(await history.evaluate(node => getComputedStyle(node, '::after').content)).toBe('none')
  })
}

for (const action of ['Send', 'Steer'] as const) {
  test(`inserts a newline with Enter and restores history on ${action} from expanded input`, { tag: ['@composer', '@history'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    await page.goto('/#/thread/alpha')
    const history = page.getByLabel('Conversation history')
    const previousMessage = history.getByText('Recent history', { exact: true })
    await expect(previousMessage).toBeVisible()

    if (action === 'Send') fixture.deferSubmit()
    else {
      fixture.deferSteering()
      fixture.notify('turn/started', { threadId: 'alpha', turn: turn('live', 'inProgress') })
    }
    const method = action === 'Send' ? 'turn/start' : 'turn/steer'
    const requests = () => fixture.frames.filter(frame => frame.method === method)
    const draft = page.getByRole('textbox', { name: 'Message' })
    const attachment = page.getByRole('region', { name: 'Draft attachments' }).getByRole('img')
    const expand = page.locator('#expand-composer')
    const text = 'The same message can be drafted again'
    await draft.fill(text)
    await page.locator('#attachment-input').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: png })
    await expect(attachment).toBeVisible()
    await expand.click()
    await expect(expand).toHaveAttribute('aria-expanded', 'true')
    await expect(history).toBeHidden()

    const submit = page.getByRole('button', { name: action, exact: true })
    await expect(submit).toBeEnabled()
    await draft.press('Enter')
    await expect(draft).toHaveValue(text + '\n')
    await expect(expand).toHaveAttribute('aria-expanded', 'true')
    await expect(history).toBeHidden()
    await expect(attachment).toBeVisible()
    expect(requests()).toHaveLength(0)

    await submit.click()
    await expect.poll(() => requests().length).toBe(1)
    await expect(previousMessage).toBeVisible()
    await expect(expand).toHaveAttribute('aria-expanded', 'false')
    await expect(submit).toBeDisabled()
    await expect(draft).toHaveValue('')
    await expect(attachment).toHaveCount(0)
    await draft.fill(text + '\n')
    await draft.press('Enter')
    await expect(draft).toHaveValue(text + '\n')

    if (action === 'Send') fixture.releaseSubmit()
    else fixture.releaseSteering()
    if (action === 'Send') await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled()
    await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeEnabled()
    await expect(draft).toHaveValue(text + '\n')
    await expect(attachment).toHaveCount(0)
    expect(requests()).toHaveLength(1)
  })
}

test('keeps the visible paragraph in place when the final older page removes the pagination button', { tag: ['@history', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const fixture = await installFixture(page)
  const lines = 'A line of history.\n\n'.repeat(45)
  fixture.setRecentItems([agent(`Recent history\n\n${lines}Reading anchor\n\n${lines}`)])
  await page.goto('/#/thread/alpha')
  const paragraph = page.getByText('Reading anchor', { exact: true })
  await paragraph.evaluate(node => node.scrollIntoView({ block: 'center' }))
  const before = (await paragraph.boundingBox())!.y
  await page.getByRole('button', { name: 'Load older turns' }).evaluate((button: HTMLButtonElement) => button.click())
  await expect(page.getByText('Older history')).toBeAttached()
  await expect(page.locator('#older')).toBeHidden()
  expect(Math.abs((await paragraph.boundingBox())!.y - before)).toBeLessThanOrEqual(1)
})

test('scrolls the entire desktop sidebar independently of conversation history', { tag: ['@threads', '@history'] }, async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 550 })
  const fixture = await installFixture(page)
  fixture.populateLongLists()
  await page.goto('/#/thread/alpha')
  const sidebar = page.getByRole('complementary', { name: 'Threads' })
  const heading = sidebar.getByRole('heading', { name: 'Threads', exact: true })
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  const search = sidebar.getByRole('searchbox', { name: 'Search threads' })
  const lastThread = sidebar.locator('[data-thread-id=beta]')
  const history = page.getByLabel('Conversation history')
  await expect(sidebar.locator('[data-thread-id]')).toHaveCount(12)
  await expect(history).toContainText('Recent history')
  await expect(heading).toBeInViewport({ ratio: 1 })
  await expect(search).toBeInViewport({ ratio: 1 })
  await expect(lastThread).not.toBeInViewport()

  const { sidebarTop, sidebarMaxTop } = await sidebar.locator('.sidebar-scroll').evaluate(node => {
    const maxTop = node.scrollHeight - node.clientHeight
    node.scrollTop = maxTop / 2
    return { sidebarTop: node.scrollTop, sidebarMaxTop: maxTop }
  })
  expect(sidebarTop).toBeGreaterThan(1)
  expect(sidebarMaxTop - sidebarTop).toBeGreaterThan(1)

  const wheelAndWaitForScrollEnd = async (scroller: Locator, deltaY: number) => {
    const pendingScroll = await scroller.evaluateHandle(node => ({
      ended: new Promise<void>(resolve => {
        node.addEventListener('scrollend', () => resolve(), { once: true })
      }),
    }))
    try {
      await page.mouse.wheel(0, deltaY)
      await pendingScroll.evaluate(({ ended }) => ended)
    } finally {
      await pendingScroll.dispose()
    }
  }

  await history.hover()
  const { scrollTop: initialHistoryTop, scrollHeight, clientHeight } = await history.evaluate(node => ({
    scrollTop: node.scrollTop, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight,
  }))
  expect(Math.abs(scrollHeight - clientHeight - initialHistoryTop)).toBeLessThanOrEqual(1)
  await wheelAndWaitForScrollEnd(history, -250)
  const historyTop = await history.evaluate(node => node.scrollTop)
  expect(historyTop).toBeLessThan(initialHistoryTop)
  const sidebarTopAfterHistoryScroll = await sidebar.locator('.sidebar-scroll').evaluate(node => node.scrollTop)
  expect(Math.abs(sidebarTopAfterHistoryScroll - sidebarTop)).toBeLessThanOrEqual(1)

  await sidebar.locator('[data-thread-id=thread-9]').hover()
  await wheelAndWaitForScrollEnd(sidebar.locator('.sidebar-scroll'), 2000)
  await expect(lastThread).toBeInViewport({ ratio: 1 })
  await expect(heading).not.toBeInViewport()
  await expect(search).not.toBeInViewport()
  expect(await sidebar.locator('.sidebar-scroll').evaluate(node => node.scrollTop)).toBeGreaterThan(sidebarTop)
  const finalHistoryTop = await history.evaluate(node => node.scrollTop)
  expect(Math.abs(finalHistoryTop - historyTop)).toBeLessThanOrEqual(1)
})

test('recovers a failed initial connection from the list and keeps it open on reconnect', { tag: ['@connection', '@threads', '@mobile'] }, async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const remoteEndpoint = 'wss://pc.example.test/codex/ws'
  const defaultEndpoint = new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href
  await page.routeWebSocket(defaultEndpoint, socket => socket.close({ code: 1011 }))
  const fixture = await installFixture(page, remoteEndpoint)
  await page.goto('/')
  const sidebar = page.getByRole('complementary', { name: 'Threads' })
  const settings = sidebar.getByRole('button', { name: 'Connection Settings', exact: true })
  const reconnect = sidebar.getByRole('button', { name: 'Reconnect', exact: true })
  const status = sidebar.locator('#status')
  const statusIcon = status.locator('.ui-icon')
  const statusLabel = status.locator('.connection-state-label')
  const dialog = page.getByRole('dialog', { name: 'Connection Settings' })
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(sidebar.getByRole('alert')).toBeVisible()
  await openSidebarOptions(page)
  await expect(settings).toBeInViewport({ ratio: 1 })
  await expect(reconnect).toBeInViewport({ ratio: 1 })
  const settingsIcon = settings.locator('.ui-icon[aria-hidden=true]')
  const reconnectIcon = reconnect.locator('.ui-icon')
  await expect(settingsIcon).toHaveCSS('mask-image', iconPath('settings'))
  await expect(reconnectIcon).toHaveCSS('mask-image', iconPath('refresh'))
  for (const property of ['width', 'height', 'background-color']) {
    await expect(settingsIcon).toHaveCSS(property,
      await reconnectIcon.evaluate((icon, property) => getComputedStyle(icon).getPropertyValue(property), property))
  }
  await expect(status).toHaveAttribute('role', 'status')
  await expect(status).toHaveAttribute('title', 'Disconnected')
  await expect(statusLabel).toHaveText('Disconnected')
  await expect(statusIcon).toBeVisible()
  await expect(statusIcon).toHaveCSS('mask-image', iconPath('cloud-off'))
  await settings.press('Enter')
  await expect(dialog.getByRole('heading', { name: 'Connection Settings' })).toBeFocused()
  await dialog.getByLabel('WebSocket URL').fill(remoteEndpoint)
  await dialog.getByRole('button', { name: 'Save and Connect' }).click()
  const alphaButton = page.locator('#threads [data-thread-id=alpha]')
  await alphaButton.click()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Draft before disconnect')
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await openSidebarOptions(page)
  await expect(status).toBeVisible()
  await expect(status).toHaveAttribute('title', 'Connected')
  await expect(statusIcon).toHaveCSS('mask-image', iconPath('cloud-check'))
  await settings.click()
  await expect(dialog.getByLabel('WebSocket URL')).toHaveValue(remoteEndpoint)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await fixture.sockets.at(-1)!.close({ code: 1011 })
  await expect(status).toHaveAttribute('title', 'Disconnected')
  await expect(statusIcon).toHaveCSS('mask-image', iconPath('cloud-off'))
  const initialize = Promise.withResolvers<void>()
  fixture.delayNextInitialize(initialize.promise)
  await openSidebarOptions(page)
  await reconnect.press('Space')
  await openSidebarOptions(page)
  await expect(status).toHaveAttribute('title', 'Connecting…')
  await expect(statusLabel).toHaveText('Connecting…')
  await expect(statusIcon).toHaveCSS('mask-image', iconPath('clock'))
  await expect(reconnect).toBeDisabled()
  initialize.resolve()
  await expect(status).toHaveAttribute('title', 'Connected')
  await expect(statusLabel).toHaveText('Connected')
  await expect(statusIcon).toBeVisible()
  await expect(statusIcon).toHaveCSS('mask-image', iconPath('cloud-check'))
  await expect(reconnect).toBeEnabled()
  await expect(page.locator('main')).toHaveAttribute('inert', '')
  await reconnect.press('Escape')
  await alphaButton.click()
  await expect(draft).toHaveValue('Draft before disconnect')
})

test('resizes the mobile draft on Shift+Enter and paste, and sends by Enter after IME confirmation', { tag: ['@composer', '@mobile'] }, async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.locator('#threads [data-thread-id=alpha]').click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send' })
  const height = () => draft.evaluate(node => node.getBoundingClientRect().height)
  const oneLine = await height()
  await draft.click()
  const chrome = await context.newCDPSession(page)
  await chrome.send('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 })
  await expect(draft).toHaveValue('にほん')
  await expect(send).toBeEnabled()
  await draft.dispatchEvent('keydown', { key: 'Enter' })
  await chrome.send('Input.insertText', { text: '日本' })
  await expect(draft).toHaveValue('日本')
  await draft.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  await draft.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 })
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
  await draft.press('Shift+Enter')
  await expect(draft).toHaveValue('日本\n')
  expect(await height()).toBe(oneLine)
  for (let i = 0; i < 4; i++) await draft.press('Shift+Enter')
  const multiline = '日本' + '\n'.repeat(5)
  await expect(draft).toHaveValue(multiline)
  expect(await height()).toBeGreaterThan(oneLine)

  const pasted = 'Pasted content\n'.repeat(30)
  await page.evaluate(text => navigator.clipboard.writeText(text), pasted)
  await draft.press('Control+V')
  await expect(draft).toHaveValue(multiline + pasted)
  expect(await height()).toBe(760 / 4)
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
  const sendBox = (await send.boundingBox())!
  const draftBox = (await draft.boundingBox())!
  expect(sendBox.y).toBeGreaterThanOrEqual(draftBox.y + draftBox.height)
  expect(sendBox.width).toBeGreaterThanOrEqual(44)
  expect(sendBox.height).toBeGreaterThanOrEqual(44)
  await draft.press('Enter')
  await expect(draft).toHaveValue('')
  expect(await height()).toBe(oneLine)
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  await expect(stop).toBeEnabled()
  const stopBox = (await stop.boundingBox())!
  expect(stopBox.width).toBeGreaterThanOrEqual(44)
  expect(stopBox.height).toBeGreaterThanOrEqual(44)
  expect(fixture.frames.filter(frame => frame.method === 'turn/start').map(frame => frame.params)).toMatchObject([
    { threadId: 'alpha', input: [{ type: 'text', text: multiline + pasted }] },
  ])
})

test('keeps send, stop and decisions reachable with long content in the dark mobile layout', { tag: ['@composer', '@approvals-subagents', '@history', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.emulateMedia({ colorScheme: 'dark' })
  const fixture = await installFixture(page)
  fixture.populateLongLists()
  fixture.setRecentItems([agent(`\`\`\`sh\n${'long-line-'.repeat(100)}\n\`\`\``)])
  await page.goto('/#/thread/alpha')
  await expect(page.locator('.markdown .text-block')).toBeVisible()
  await page.getByRole('textbox', { name: 'Message' }).fill('Use this attachment')
  await page.locator('#attachment-input').setInputFiles({
    name: `${'long-image-name-'.repeat(11)}.png`, mimeType: 'image/png', buffer: png,
  })
  await expect(page.getByRole('region', { name: 'Draft attachments' })).toBeVisible()
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await expect(send).toBeInViewport({ ratio: 1 })
  await send.click()
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  await expect(stop).toBeInViewport({ ratio: 1 })
  fixture.request('long-approval', 'item/commandExecution/requestApproval', {
    threadId: 'alpha', turnId: 'live', itemId: 'command', command: 'echo ' + 'long-command '.repeat(100),
  })
  const dialog = page.getByRole('dialog', { name: 'Command approval' })
  await expect(dialog.getByLabel('Approval details')).toContainText('long-command')
  const decline = dialog.getByRole('radio', { name: 'Decline' })
  await expect(decline).toBeInViewport({ ratio: 1 })
  await decline.check()
  expect(fixture.responses.size).toBe(0)
  await dialog.getByRole('button', { name: 'Confirm decision' }).click()
  await expect.poll(() => fixture.responses.get('long-approval')).toEqual({ decision: 'decline' })
  await expect(stop).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
})

test('keeps mobile approval details and decision destinations aligned through queue changes', { tag: ['@approvals-subagents', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const fixture = await installFixture(page)
  fixture.populateLongLists()
  await page.goto('/')
  await page.locator('#threads [data-thread-id=alpha]').click()
  const title = page.getByRole('heading', { name: /^Alpha / })
  const base = { threadId: 'beta', turnId: 'other-turn' }
  const requestCommand = (id: string, availableDecisions: string[]) => {
    fixture.request(id, 'item/commandExecution/requestApproval', {
      ...base, itemId: id, command: `Command for ${id}`, availableDecisions,
    })
  }
  requestCommand('first', ['decline'])
  const changes = [{
    path: '/workspace/beta/note.txt', kind: { type: 'add' },
    diff: '+very-long-line'.repeat(75) + '\n' + '+diff line\n'.repeat(120) + '+last diff line',
  }]
  fixture.notify('item/fileChange/patchUpdated', { ...base, itemId: 'file-item', changes })
  fixture.request('file', 'item/fileChange/requestApproval', { ...base, itemId: 'file-item', reason: 'File reason' })
  requestCommand('third', ['decline'])
  const summary = page.getByRole('button', { name: '3 pending · Command approval Beta' })
  const dialog = page.locator('#approval-dialog')
  const details = dialog.getByLabel('Approval details')

  await summary.click()
  await expect(details).toContainText('Command for first')
  await expect(dialog.getByRole('radio', { name: 'Approve once' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(summary).toBeFocused()
  expect(fixture.responses.size).toBe(0)
  await summary.click()
  await dialog.getByRole('button', { name: 'Next' }).click()
  await dialog.getByRole('button', { name: 'Previous' }).click()
  await expect(details).toContainText('Command for first')
  await dialog.getByRole('button', { name: 'Next' }).click()
  await expect(dialog.getByRole('heading')).toHaveText('File change approval')
  const targetName = 'Beta · A long conversation name with a distinguishing suffix'
  fixture.notify('thread/name/updated', { threadId: 'beta', threadName: targetName })
  const target = dialog.getByText(targetName, { exact: true })
  await expect(target).toBeVisible()
  expect(await target.evaluate(node => node.scrollHeight <= node.clientHeight)).toBe(true)
  await expect(dialog.getByText('File reason', { exact: true })).toBeVisible()
  await expect(details).toContainText('+last diff line')
  expect(await details.evaluate(node => node.scrollWidth)).toBe(await details.evaluate(node => node.clientWidth))
  await details.evaluate(node => { node.scrollTop = node.scrollHeight })
  const detailTop = await details.evaluate(node => node.scrollTop)
  expect(detailTop).toBeGreaterThan(0)
  for (const control of [target, dialog.getByRole('radio', { name: 'Approve once' })]) {
    await expect(control).toBeInViewport({ ratio: 1 })
  }

  requestCommand('fourth', ['cancel'])
  fixture.notify('serverRequest/resolved', { requestId: 'first', threadId: 'beta' })
  await expect(dialog.getByRole('status')).toHaveText('1 of 3')
  await expect(details).toContainText('+last diff line')
  expect(await details.evaluate(node => node.scrollTop)).toBe(detailTop)

  await dialog.getByRole('radio', { name: 'Approve once' }).check()
  fixture.notify('item/fileChange/patchUpdated', {
    ...base, itemId: 'file-item', changes: [{ ...changes[0], diff: '+revised diff' }],
  })
  await expect(details).toContainText('+revised diff')
  await expect(dialog.getByRole('heading')).toBeFocused()
  await expect(dialog.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
  expect(fixture.responses.size).toBe(0)

  fixture.notify('serverRequest/resolved', { requestId: 'file', threadId: 'beta' })
  await expect(details).toHaveText('Command for third')
  await expect(dialog.getByRole('radio', { name: 'Approve once' })).toHaveCount(0)
  await dialog.getByRole('radio', { name: 'Decline' }).check()
  await dialog.getByRole('button', { name: 'Confirm decision' }).click()
  await expect.poll(() => fixture.responses.get('third')).toEqual({ decision: 'decline' })
  await expect(details).toHaveText('Command for fourth')
  await expect(dialog.getByRole('radiogroup', { name: 'Approval choices' })).toBeHidden()
  await dialog.getByRole('button', { name: 'Cancel turn' }).click()
  expect(fixture.responses.has('fourth')).toBe(false)
  await dialog.getByRole('button', { name: 'Confirm cancellation' }).click()
  await expect.poll(() => fixture.responses.get('fourth')).toEqual({ decision: 'cancel' })
  expect([...fixture.responses.keys()]).toEqual(['third', 'fourth'])
  await expect(dialog).toBeHidden()
  await expect(title).toBeFocused()
})

test('renders native historical and live reasoning, plan, command and file changes', { tag: ['@history', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRecentItems([
    { id: 'history-plan', type: 'plan', text: 'Stored proposed plan' },
    { id: 'history-summary', type: 'reasoning', summary: ['Stored reasoning summary'], content: ['Private history'] },
    { id: 'unknown', type: 'futureWidget', text: '<script>alert(1)</script>' },
    { id: 'missing', type: 'fileChange', status: 'failed', changes: [{ path: 'unavailable.txt', kind: { type: 'delete' } }] },
  ])
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(page.getByText('Stored proposed plan')).toBeVisible()
  const storedReasoning = page.locator('[data-type=reasoning]')
  await storedReasoning.locator('summary').click()
  await expect(storedReasoning.getByText('Stored reasoning summary')).toBeVisible()
  await expect(page.getByText('Private history')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'futureWidget' })).toBeVisible()
  const missing = page.locator('[data-type=fileChange]').first()
  await missing.locator('summary').click()
  await expect(missing.getByText('Detailed diff unavailable.')).toBeVisible()
  await expect(missing.getByText('delete unavailable.txt')).toBeVisible()

  const base = { threadId: 'alpha', turnId: 'working' }
  const reasoning = { ...base, itemId: 'reasoning' }
  fixture.notify('item/reasoning/summaryPartAdded', { ...reasoning, summaryIndex: 1 })
  fixture.notify('item/reasoning/summaryTextDelta', { ...reasoning, summaryIndex: 1, delta: 'Second section' })
  fixture.notify('item/reasoning/summaryTextDelta', { ...reasoning, summaryIndex: 0, delta: 'First section' })
  await expect(page.locator('[data-type=reasoning]')).toHaveCount(2)
  const liveReasoning = page.locator('[data-type=reasoning]').last()
  await expect(liveReasoning.locator('summary')).toBeVisible()
  await liveReasoning.locator('summary').focus()
  await page.keyboard.press('Enter')
  await expect(liveReasoning.locator('.markdown p')).toHaveText(['First section', 'Second section'])

  const proposal = { ...base, itemId: 'proposal' }
  fixture.notify('item/plan/delta', { ...proposal, delta: 'Draft proposal' })
  await expect(page.getByText('Draft proposal')).toBeVisible()
  fixture.notify('turn/plan/updated', { ...base, explanation: 'Preparing changes', plan: [
    { step: 'Read source', status: 'completed' },
    { step: 'Edit docs', status: 'inProgress' },
    { step: 'Review', status: 'pending' },
  ] })
  const plan = page.locator('.execution-plan')
  await expect(plan.getByRole('listitem')).toHaveText(['Read source Completed', 'Edit docs In progress', 'Review Pending'])
  fixture.notify('turn/plan/updated', { ...base, explanation: null, plan: [{ step: 'Review', status: 'completed' }] })
  await expect(plan.getByRole('listitem')).toHaveText(['Review Completed'])
  fixture.notify('item/completed', { ...base, item: { id: 'proposal', type: 'plan', text: 'Final proposal' } })
  await expect(page.getByText('Final proposal')).toBeVisible()
  await expect(page.getByText('Draft proposal')).toHaveCount(0)
  fixture.notify('item/completed', { ...base, item: {
    id: 'reasoning', type: 'reasoning', summary: ['Authoritative summary'], content: ['Private live output'],
  } })
  fixture.notify('item/reasoning/summaryTextDelta', { ...reasoning, summaryIndex: 0, delta: 'ignored' })
  await expect(liveReasoning.locator('details')).toHaveAttribute('open')
  await expect(liveReasoning.locator('.markdown p')).toHaveText('Authoritative summary')
  await expect(page.getByText('Private live output')).toHaveCount(0)

  const diff = '--- a/file\n+++ b/file\n@@ -1 +1 @@\n-  old\n+  <img src="https://example.invalid/diff">\n'
  const change = { path: '<b>file</b>', kind: { type: 'update', move_path: 'renamed' }, diff }
  fixture.notify('item/started', { ...base, item: { id: 'edit', type: 'fileChange', status: 'inProgress', changes: [] } })
  const files = page.locator('[data-type=fileChange]').last()
  await files.locator('summary').click()
  fixture.notify('item/fileChange/patchUpdated', { ...base, itemId: 'edit', changes: [change] })
  await expect(files.getByText('update <b>file</b> → renamed')).toBeVisible()
  await expect(files.locator('.diff-added')).toContainText('+  <img')
  await expect(files.locator('.diff-removed')).toContainText('-  old')
  await expect(files.locator('.diff-hunk')).toContainText('@@ -1 +1 @@')
  await expect(files.locator('img, b')).toHaveCount(0)

  const command = { id: 'command', type: 'commandExecution', command: 'fixture command', cwd: '/test/<b>', status: 'inProgress' }
  fixture.notify('item/started', { ...base, item: command })
  const execution = page.locator('[data-type=commandExecution]')
  await expect(page.locator('[data-turn-id=working] .operation-group')).toHaveAttribute('open')
  await expect(files.locator('details')).toHaveAttribute('open')
  await expect(execution.locator('summary')).toContainText('Running')
  await execution.locator('summary').click()
  await expect(execution.getByText('Working directory /test/<b>')).toBeVisible()
  await expect(execution.getByText('Exit code', { exact: false })).toHaveCount(0)
  fixture.notify('item/completed', { ...base, item: {
    ...command, status: 'failed', exitCode: 1, durationMs: 42, aggregatedOutput: '  <script>fixture</script>\n',
  } })
  await expect(execution.locator('summary')).toContainText('Failed')
  await expectTablerIcon(execution.locator('.execution-status'), 'exclamation-circle')
  await expect(execution.getByText('Duration 42 ms')).toBeVisible()
  expect(await execution.getByLabel('Command output', { exact: true }).textContent()).toBe('  <script>fixture</script>\n')
  await expect(execution.locator('script, b')).toHaveCount(0)

  await page.evaluate(() => {
    const values: string[] = []
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (value: string) => { values.push(value) } } })
    Object.defineProperty(window, 'fixtureCopies', { value: values })
  })
  await files.getByRole('button', { name: 'Copy diff' }).click()
  await execution.getByRole('button', { name: 'Copy command output' }).click()
  expect(await page.evaluate(() => Reflect.get(window, 'fixtureCopies'))).toEqual([diff, '  <script>fixture</script>\n'])

  fixture.notify('item/completed', { ...base, item: { id: 'edit', type: 'fileChange', status: 'completed', changes: [change] } })
  fixture.notify('turn/completed', { threadId: 'alpha', turn: turn('working', 'completed') })
  await expect(plan.getByRole('listitem')).toHaveText(['Review Completed'])
  await expect(files.locator('details')).toHaveAttribute('open')
  await expect(liveReasoning.locator('details')).toHaveAttribute('open')
  await expect(execution.locator('details')).toHaveAttribute('open')

  await page.getByRole('link', { name: /Beta/ }).click()
  fixture.notify('item/plan/delta', { ...base, itemId: 'late', delta: 'Late Alpha content' })
  await expect(page.locator('#title')).toHaveText('Beta')
  await expect(page.getByText(/Late Alpha content|Review Completed|Authoritative summary/)).toHaveCount(0)
})

test('keeps long code, commands and diffs inside a mobile conversation', { tag: ['@history', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 740 })
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  const base = { threadId: 'alpha', turnId: 'overflow' }
  const long = 'long-text-'.repeat(140)
  fixture.notify('item/completed', { ...base, item: agent(`\`\`\`txt\n${long}\n\`\`\``) })
  fixture.notify('item/completed', { ...base, item: {
    id: 'command', type: 'commandExecution', command: long, cwd: '/' + long, status: 'declined', aggregatedOutput: long,
  } })
  fixture.notify('item/completed', { ...base, item: {
    id: 'patch', type: 'fileChange', status: 'completed', changes: [
      { path: '/' + long, diff: '+' + long, kind: { type: 'add' } },
    ],
  } })
  const command = page.locator('[data-type=commandExecution]')
  await expect(command.locator('summary')).toContainText('Declined')
  await page.getByText('2 operations', { exact: true }).click()
  await command.locator('summary').click()
  const files = page.locator('[data-type=fileChange]')
  await files.locator('summary').click()
  await expect(page.getByRole('button', { name: 'Copy code (txt)' })).toBeVisible()
  for (const pre of await page.locator('.scrollable-text').all()) {
    expect(await pre.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
  }
  expect(await page.locator('#scroll').evaluate(node => node.scrollWidth)).toBe(390)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
})

test('loads Marked once on first Markdown and upgrades the latest visible bodies in place', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  const source = 'Earlier **history**\n\n' + 'A history paragraph.\n\n'.repeat(60)
  fixture.setRecentItems([agent(source), { id: 'anchor', type: 'agentMessage', text: '**Reading anchor**' }])
  const responseBody = await markedBrowserBuild()
  const response = Promise.withResolvers<void>()
  let requests = 0
  const hash = createHash('sha384').update(responseBody).digest('base64')
  await page.route('**/', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: {
      ...response.headers(), 'content-security-policy': `script-src 'self' 'sha384-${hash}'`,
    } })
  })
  await page.route(markedUrl, async route => {
    requests++
    expect(route.request().headers().referer).toBeUndefined()
    await response.promise
    await route.fulfill({ headers: markedHeaders, body: responseBody })
  })
  await page.goto('/')
  const alpha = page.locator('#threads [data-thread-id=alpha]')
  await expect(alpha).toBeVisible()
  await expect(page.locator('script[src*="marked@"]')).toHaveCount(0)
  expect(requests).toBe(0)
  await alpha.click()

  const anchor = page.locator('[data-turn-id=recent] [data-type=agentMessage] > .markdown').last()
  await expect(anchor).toHaveText('**Reading anchor**')
  const script = page.locator('script[src*="marked@"]')
  await expect(script).toHaveAttribute('integrity', /^sha384-/)
  await expect(script).toHaveAttribute('crossorigin', 'anonymous')
  await expect(script).toHaveAttribute('referrerpolicy', 'no-referrer')
  await expect.poll(() => requests).toBe(1)

  const base = { threadId: 'alpha', turnId: 'markdown-stream', itemId: 'response' }
  const live = page.locator('[data-turn-id=markdown-stream] .markdown')
  fixture.notify('item/agentMessage/delta', { ...base, delta: '**Stream' })
  await expect(live).toHaveText('**Stream')
  fixture.notify('item/agentMessage/delta', { ...base, delta: ' complete**\n\n' + 'Trailing line\n'.repeat(80) })
  await expect(live).toContainText('**Stream complete**')
  await anchor.evaluate(node => {
    const scroll = node.closest('#scroll')!
    scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 8
  })
  const top = await anchor.evaluate(node => node.getBoundingClientRect().top)

  response.resolve()
  await expect(live.locator('strong')).toHaveText('Stream complete')
  await expect(anchor.locator('strong')).toHaveText('Reading anchor')
  const nextTop = await anchor.evaluate(node => node.getBoundingClientRect().top)
  expect(Math.abs(nextTop - top)).toBeLessThanOrEqual(1)
  expect(requests).toBe(1)
})

test('upgrades the selected thread after switching while Marked loads', { tag: ['@history', '@threads'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRecentItems([agent('**Alpha history**')])
  const response = Promise.withResolvers<void>()
  let requests = 0
  await page.route(markedUrl, async route => {
    requests++
    await response.promise
    await route.fulfill({ headers: markedHeaders, body: await markedBrowserBuild() })
  })
  await page.goto('/')
  await page.locator('#threads [data-thread-id=alpha]').click()
  await expect(page.locator('.markdown-plain')).toHaveText('**Alpha history**')
  await page.locator('#threads [data-thread-id=beta]').click()
  await expect(page.locator('main #title')).toHaveText('Beta')
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeEditable()
  fixture.notify('item/agentMessage/delta', { threadId: 'beta', turnId: 'beta-live', itemId: 'reply', delta: '**Beta reply**' })
  const reply = page.locator('[data-turn-id=beta-live] .markdown')
  await expect(reply).toHaveText('**Beta reply**')
  response.resolve()
  await expect(reply.locator('strong')).toHaveText('Beta reply')
  await expect(page.locator('#timeline')).not.toContainText('Alpha history')
  await page.locator('#threads [data-thread-id=alpha]').click()
  await expect(page.locator('#timeline .markdown strong')).toHaveText('Alpha history')
  expect(requests).toBe(1)
})

for (const failure of ['network failure', 'CSP rejection', 'tampered response'] as const) {
  test('preserves plain text and copy during loading and after ' + failure, { tag: '@history' }, async ({ page, context }) => {
    const fixture = await installFixture(page)
    const userSource = '  **Question**  \n\n\tA detail'
    const replySource = '**Answer**\n\n  A detail\t '
    fixture.setRecentItems([
      { id: 'question', type: 'userMessage', content: [{ type: 'text', text: userSource, text_elements: [] }] },
      agent(replySource),
    ])
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.addInitScript(() => {
      document.addEventListener('error', event => {
        if (event.target instanceof HTMLScriptElement && event.target.src.includes('/marked@')) {
          document.documentElement.dataset.markedError = 'true'
        }
      }, true)
    })
    if (failure === 'CSP rejection') {
      await page.route('**/', async route => {
        const response = await route.fetch()
        await route.fulfill({ response, headers: {
          ...response.headers(), 'content-security-policy': "script-src 'self'",
        } })
      })
    }
    const release = Promise.withResolvers<void>()
    let requests = 0
    let recover = false
    await page.route(markedUrl, async route => {
      requests++
      await release.promise
      if (recover) await route.fulfill({ headers: markedHeaders, body: await markedBrowserBuild() })
      else if (failure === 'network failure') await route.abort('failed')
      else await route.fulfill({
        headers: markedHeaders,
        body: Buffer.concat([await markedBrowserBuild(), Buffer.from('\n/* tampered */')]),
      })
    })
    await page.goto('/')
    await page.locator('#threads [data-thread-id=alpha]').click()
    const user = page.locator('.user-text')
    const reply = page.locator('[data-type=agentMessage] .markdown')
    await expect(reply).toHaveClass(/markdown-plain/)
    await expect(reply).toHaveCSS('white-space', 'pre-wrap')
    fixture.notify('turn/plan/updated', {
      threadId: 'alpha', turnId: 'markdown-plan', explanation: '**Why**', plan: [
        { step: '> Review\n>   details', status: 'pending' },
        { step: '~~~txt\n  exact  \n~~~', status: 'inProgress' },
        { step: 'Finish', status: 'completed' },
      ],
    })
    const plan = page.locator('.execution-plan')
    await expect(plan.locator('.markdown-plain').first()).toHaveText('**Why**')
    const expectedPlan = '**Why**\n\n1. [Pending]\n\n   > Review\n   >   details\n'
      + '2. [In progress]\n\n   ~~~txt\n     exact  \n   ~~~\n3. [Completed]\n\n   Finish'

    async function expectPlainCopy() {
      expect(await user.textContent()).toBe(userSource)
      expect(await reply.textContent()).toBe(replySource)
      for (const [label, expected] of [
        ['Copy message text', userSource], ['Copy response', replySource], ['Copy execution plan', expectedPlan],
      ]) {
        await page.getByRole('button', { name: label, exact: true }).click()
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected)
      }
    }

    if (failure !== 'CSP rejection') {
      await expect.poll(() => requests).toBe(1)
      await expectPlainCopy()
    }
    release.resolve()
    await expect(page.locator('html')).toHaveAttribute('data-marked-error', 'true')
    await expectPlainCopy()
    await page.locator('#threads [data-thread-id=beta]').click()
    await page.locator('#threads [data-thread-id=alpha]').click()
    await expect(reply).toHaveClass(/markdown-plain/)
    expect(requests).toBe(failure === 'CSP rejection' ? 0 : 1)
    if (failure === 'network failure') {
      recover = true
      await page.reload()
      await expect(reply.locator('strong')).toHaveText('Answer')
      expect(requests).toBe(2)
    }
  })
}

test('keeps the reading position during streaming and follows output near the bottom', { tag: '@history' }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRecentItems([agent('Earlier history\n' + 'History line\n'.repeat(100))])
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(page.getByText('Earlier history', { exact: false })).toBeVisible()
  const scroll = page.locator('#scroll')
  await scroll.evaluate(node => { node.scrollTop = 120 })
  const base = { threadId: 'alpha', turnId: 'streaming', itemId: 'response' }
  fixture.notify('item/agentMessage/delta', { ...base, delta: 'Live output\n' + 'Another line\n'.repeat(80) })
  const live = page.locator('[data-type=agentMessage]').last()
  await expect(live).toContainText('Live output')
  expect(await scroll.evaluate(node => node.scrollTop)).toBe(120)
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(page.viewportSize()!.height)
  await scroll.evaluate(node => { node.scrollTop = node.scrollHeight - node.clientHeight - 30 })
  fixture.notify('item/agentMessage/delta', { ...base, delta: 'At the end\n'.repeat(30) })
  await expect(live).toContainText('At the end')
  expect(await scroll.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThan(2)
})

test('places conversation status after the Goal and preserves the reading position when it changes', { tag: ['@history', '@goals-skills'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRecentItems([agent(Array.from({ length: 80 }, (_, index) => `Saved paragraph ${index + 1}`).join('\n\n'))])
  await page.goto('/#/thread/alpha')
  const history = page.getByLabel('Conversation history', { exact: true })
  const timeline = history.locator('#timeline')
  const goal = history.locator('#thread-goal-summary')
  const feedback = history.locator('#thread-feedback')
  const status = feedback.getByRole('status')
  const reading = timeline.getByText('Saved paragraph 20', { exact: true })
  await expect(reading).toBeVisible()
  await expect(goal).toBeHidden()
  await expect(feedback).toBeHidden()
  await expect(page.getByRole('form', { name: 'Composer' }).locator('#thread-status')).toHaveCount(0)

  const changeStatus = (running: boolean) => fixture.notify('thread/status/changed', {
    threadId: 'alpha', status: running ? { type: 'active', activeFlags: [] } : { type: 'idle' },
  })
  await history.evaluate(node => { node.scrollTop = node.scrollHeight })
  changeStatus(true)
  await expect(status).toHaveText('Turn running')
  await expect(status).toBeInViewport({ ratio: 1 })
  const gap = (await status.boundingBox())!.y - await timeline.evaluate(node => node.getBoundingClientRect().bottom)
  expect(gap).toBeGreaterThanOrEqual(0)
  expect(gap).toBeLessThan(20)

  fixture.notify('thread/goal/updated', {
    threadId: 'alpha', turnId: null,
    goal: { threadId: 'alpha', objective: 'Review saved history', status: 'active', tokenBudget: null,
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 },
  })
  await expect(goal).toHaveText('Goal · Active · Review saved history')
  const goalBox = (await goal.boundingBox())!
  const statusBox = (await status.boundingBox())!
  expect(goalBox.y).toBeGreaterThanOrEqual(await timeline.evaluate(node => node.getBoundingClientRect().bottom))
  expect(statusBox.y).toBeGreaterThanOrEqual(goalBox.y + goalBox.height)
  expect(statusBox.x).toBeCloseTo(goalBox.x, 0)
  expect(statusBox.width).toBeCloseTo(goalBox.width, 0)

  await reading.evaluate(node => node.scrollIntoView({ block: 'center' }))
  const readingTop = () => history.evaluate(node => node.scrollTop)
  const paragraphTop = () => reading.evaluate(node => node.getBoundingClientRect().top)
  const previousTop = await readingTop()
  const previousParagraph = await paragraphTop()
  expect(previousTop).toBeGreaterThan(0)
  await expect(status).not.toBeInViewport()
  changeStatus(false)
  await expect(feedback).toBeHidden()
  expect(await readingTop()).toBe(previousTop)
  expect(await paragraphTop()).toBe(previousParagraph)
  changeStatus(true)
  await expect(status).toHaveText('Turn running')
  expect(await readingTop()).toBe(previousTop)
  expect(await paragraphTop()).toBe(previousParagraph)
})

test('supports the selection clipboard fallback and reports when copying is unavailable', { tag: '@history' }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: (command: string) => {
        const selection = document.activeElement as HTMLTextAreaElement
        const clipboardData = new DataTransfer()
        const copy = new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true })
        if (command !== 'copy' || selection.selectionStart === selection.selectionEnd) return false
        selection.dispatchEvent(copy)
        Reflect.set(window, 'fallbackText', clipboardData.getData('text/plain'))
        return copy.defaultPrevented
      },
    })
  })
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  const output = '\t  preserved output\r\nsecond line\n'
  fixture.notify('item/completed', { threadId: 'alpha', turnId: 'copy', item: {
    id: 'command', type: 'commandExecution', command: 'fixture', status: 'completed', aggregatedOutput: output,
  } })
  const execution = page.locator('[data-type=commandExecution]')
  await execution.locator('summary').click()
  const button = execution.getByRole('button', { name: 'Copy command output' })
  await button.click()
  await expect(execution.getByRole('status')).toHaveText('Copied')
  await expect(button).toBeFocused()
  expect(await page.evaluate(() => Reflect.get(window, 'fallbackText'))).toBe(output)

  const source = '**Response**\r\n\r\n> [Quote](https://example.org)\r\n'
  fixture.notify('item/completed', { threadId: 'alpha', turnId: 'copy', item: agent(source) })
  const responseBar = page.locator('[data-turn-id=copy] [data-type=agentMessage] > .message-footer')
  const copyResponse = responseBar.getByRole('button', { name: 'Copy response' })
  await copyResponse.click()
  await expect(responseBar.getByRole('status')).toHaveText('Copied')
  await expect(copyResponse).toBeFocused()
  expect(await page.evaluate(() => Reflect.get(window, 'fallbackText'))).toBe(source)

  await page.evaluate(() => Object.defineProperty(document, 'execCommand', { value: () => false }))
  await copyResponse.click()
  await expect(responseBar.getByRole('status')).toHaveText('Could not copy. Select the text to copy manually.')
  await button.click()
  await expect(execution.getByRole('status')).toHaveText('Could not copy. Select the text to copy manually.')
  expect(await execution.getByLabel('Command output', { exact: true }).textContent()).toBe(output)
})

test('crossfades only the copied button after clipboard success and restarts on re-copy', { tag: '@history' }, async ({ page }) => {
  const fixture = await installFixture(page)
  const source = 'Answer with a [reference](https://example.org)\n\n```ts\nconst value = 1\n```'
  fixture.setRecentItems([agent(source)])
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    const writes: { text: string; resolve: () => void; reject: () => void }[] = []
    Reflect.set(window, 'clipboardWrites', writes)
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: (text: string) => new Promise<void>((resolve, reject) => {
        writes.push({ text, resolve, reject })
      }),
    } })
    Object.defineProperty(document, 'execCommand', { value: () => false })
  })
  await page.goto('/#/thread/alpha')
  const code = page.getByRole('button', { name: 'Copy code (ts)', exact: true })
  const response = page.getByRole('button', { name: 'Copy response', exact: true })
  const status = response.locator('..').getByRole('status')
  for (const [button, label] of [[code, 'Copy code (ts)'], [response, 'Copy response']] as const) {
    await expect(button).toHaveAttribute('title', label)
    await expect(button).toHaveAttribute('aria-label', label)
    await expect(button).toHaveText('')
    await expect(button).toHaveCSS('border-top-width', '0px')
    await expect(button.locator('.icon-copy[aria-hidden=true]')).toHaveCSS('mask-image', iconPath('copy'))
    await expect(button.locator('.icon-check[aria-hidden=true]')).toHaveCSS('mask-image', iconPath('check'))
  }
  expect(await page.request.get(await maskIconUrl(response.locator('.icon-check')))).toBeOK()

  await code.focus()
  await page.keyboard.press('Tab')
  await expect(page.getByLabel('ts code', { exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(response).toBeFocused()
  await expect(response).toHaveCSS('outline-style', 'solid')
  const bounds = await response.boundingBox()

  const opacities = (button: Locator, time?: number) => button.evaluate(async (node, time) => {
    if (time !== undefined) {
      const animations = node.getAnimations({ subtree: true })
      if (animations.length !== 2) throw new Error('Expected an opacity animation for each icon')
      for (const animation of animations) animation.pause()
      await Promise.all(animations.map(animation => animation.ready))
      // Read exact animation times without relying on when the test runner wakes up.
      for (const animation of animations) animation.currentTime = time
    }
    return Array.from(node.querySelectorAll('.ui-icon'), icon => Number(getComputedStyle(icon).opacity))
  }, time)
  const completeWrite = (index: number, outcome: 'resolve' | 'reject' = 'resolve') =>
    page.evaluate(({ index, outcome }) => {
      const write = Reflect.get(window, 'clipboardWrites')[index]
      write[outcome]()
      return write.text
    }, { index, outcome })

  await page.keyboard.press('Enter')
  expect(await opacities(response)).toEqual([1, 0])
  await expect(status).toBeEmpty()
  expect(await completeWrite(0)).toBe(source)
  expect(await opacities(response)).toEqual([0, 1])
  await expect(status).toHaveText('Copied')
  await expect(status).toHaveClass('visually-hidden')
  expect(await opacities(response, 1000)).toEqual([0, 1])
  expect(await opacities(response, 1100)).toEqual([expect.closeTo(1 / 30), expect.closeTo(29 / 30)])
  expect(await opacities(response, 2500)).toEqual([0.5, 0.5])
  expect(await opacities(code)).toEqual([1, 0])
  expect(await response.boundingBox()).toEqual(bounds)
  expect(await response.locator('.icon-copy').boundingBox()).toEqual(await response.locator('.icon-check').boundingBox())

  await response.press('Space')
  expect(await opacities(response)).toEqual([0.5, 0.5])
  expect(await completeWrite(1)).toBe(source)
  expect(await opacities(response)).toEqual([0, 1])
  expect(await opacities(response, 1000)).toEqual([0, 1])
  expect(await opacities(response, 3999)).toEqual([expect.closeTo(0.999667, 5), expect.closeTo(0.000333, 5)])
  expect(await opacities(response, 4000)).toEqual([1, 0])
  expect(await response.boundingBox()).toEqual(bounds)

  await response.press('Enter')
  await completeWrite(2)
  expect(await opacities(response)).toEqual([0, 1])
  await response.press('Enter')
  await completeWrite(3, 'reject')
  await expect(status).toHaveText('Could not copy. Select the text to copy manually.')
  await expect(status).toBeVisible()
  expect(await opacities(response)).toEqual([1, 0])
  expect(await opacities(code)).toEqual([1, 0])
  await expect(response).toBeFocused()
})

test.describe('touch copy feedback with reduced motion', () => {
  test.use({ viewport: { width: 390, height: 760 }, hasTouch: true, reducedMotion: 'reduce' })

  test('shows the check for one second and switches back without fading', { tag: ['@history', '@mobile'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    fixture.setRecentItems([agent('Copy on touch')])
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: () => new Promise<void>(resolve => Reflect.set(window, 'finishCopy', resolve)),
      } })
    })
    await page.goto('/#/thread/alpha')
    const button = page.getByRole('button', { name: 'Copy response', exact: true })
    const bounds = (await button.boundingBox())!
    expect(bounds.width).toBe(24)
    expect(bounds.height).toBe(24)
    await button.tap()
    const check = button.locator('.icon-check')
    const copy = button.locator('.icon-copy')
    await expect(copy).toHaveCSS('opacity', '1')
    await expect(check).toHaveCSS('opacity', '0')
    await page.evaluate(() => Reflect.get(window, 'finishCopy')())
    const timing = await button.evaluate(async node => {
      const animations = node.getAnimations({ subtree: true })
      const timing = animations.map(animation => animation.effect!.getTiming())
      const opacities = () => Array.from(node.querySelectorAll('.ui-icon'), icon => getComputedStyle(icon).opacity)
      const before = opacities()
      await Promise.all(animations.map(animation => animation.finished))
      return { timing, before, after: opacities() }
    })
    expect(timing).toEqual({
      timing: Array(2).fill(expect.objectContaining({ delay: 1000, duration: 0 })),
      before: ['0', '1'],
      after: ['1', '0'],
    })
    expect(await button.boundingBox()).toEqual(bounds)
    await expect(button.locator('..').getByRole('status')).toHaveText('Copied')
  })
})

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 760 }]) {
  test(`follows OS palette changes at ${viewport.width}×${viewport.height}`, { tag: ['@threads', '@history', '@composer', '@approvals-subagents', ...(viewport.width < 768 ? ['@mobile'] : [])] }, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
    const fixture = await installFixture(page, '**/codex/ws', false, false, true)
    fixture.setRecentItems([
      {
        id: 'prompt', type: 'userMessage',
        content: [{ type: 'text', text: [
          'Show me how to run the [checks](https://example.org/checks) with `npm`.',
          '',
          '> Run locally',
          '',
          '| Check |',
          '| --- |',
          '| Build |',
        ].join('\n') }],
      },
      agent([
        'Run these commands from the project directory. See the [setup guide](https://example.org/setup) for details.',
        '',
        '```sh',
        'npm run typecheck',
        'npm test',
        '```',
      ].join('\n')),
    ])
    await page.goto('/#/thread/alpha')
    const mobile = viewport.width < 768
    const sidebar = page.locator('#sidebar')
    const composer = page.locator('#composer')
    const draft = page.locator('#draft')
    const send = page.getByRole('button', { name: 'Send', exact: true })
    const copy = page.getByRole('button', { name: 'Copy code (sh)' })
    const link = page.getByRole('link', { name: 'setup guide' })
    const bubble = page.locator('[data-type="userMessage"] > .user-content')
    const userMarkdown = bubble.locator('.user-text')
    const selectedThread = sidebar.locator('.thread-row[data-active]')
    const otherThread = sidebar.locator('.thread-row').filter({ hasText: 'Beta' })
    const settings = page.getByRole('dialog', { name: 'Connection Settings' })
    const approval = mobile ? page.locator('#approval-dialog') : page.locator('#approvals .approval')
    const capture = async (name: string) => {
      if (process.env.CAPTURE_THEME_SCREENSHOTS === '1') {
        await page.screenshot({ path: testInfo.outputPath(`${name}.png`), animations: 'disabled' })
      }
    }
    // Resolve the mix in Chrome so the assertion does not depend on OKLab rounding.
    const lightBubble = await page.evaluate(() => {
      const sample = document.createElement('div')
      sample.hidden = true
      sample.style.backgroundColor = 'color-mix(in oklab, #0d0d0d 5%, transparent)'
      document.body.append(sample)
      const color = getComputedStyle(sample).backgroundColor
      sample.remove()
      return color
    })
    const light = {
      scheme: 'light', canvas: 'rgb(252, 252, 252)', panel: 'rgb(255, 255, 255)', surface: 'rgb(249, 249, 249)',
      text: 'rgb(13, 13, 13)', muted: 'rgb(93, 93, 93)', link: 'rgb(29, 78, 216)',
      bubble: lightBubble, bubbleText: 'rgb(13, 13, 13)', bubbleBorder: 'color(srgb 0.0509804 0.0509804 0.0509804 / 0.35)',
      line: 'rgba(0, 0, 0, 0.1)', divider: 'rgba(0, 0, 0, 0.05)', highlight: 'rgba(0, 0, 0, 0.05)',
      primary: 'rgb(0, 0, 0)', primaryText: 'rgb(255, 255, 255)', primaryHover: 'rgba(0, 0, 0, 0.8)',
    } as const
    const dark = {
      scheme: 'dark', canvas: 'rgb(14, 14, 14)', panel: 'rgb(33, 33, 33)', surface: 'rgb(33, 33, 33)',
      text: 'rgb(237, 237, 237)', muted: 'rgb(205, 205, 205)', link: 'rgb(147, 197, 253)',
      bubble: 'rgba(50, 50, 50, 0.85)', bubbleText: 'rgb(255, 255, 255)', bubbleBorder: 'color(srgb 1 1 1 / 0.35)',
      line: 'rgba(255, 255, 255, 0.15)', divider: 'rgba(255, 255, 255, 0.05)', highlight: 'rgba(255, 255, 255, 0.1)',
      primary: 'rgb(255, 255, 255)', primaryText: 'rgb(0, 0, 0)', primaryHover: 'rgba(255, 255, 255, 0.8)',
    } as const

    const expectUserPalette = async (palette: typeof light | typeof dark) => {
      const quote = userMarkdown.locator('blockquote')
      const header = userMarkdown.getByRole('columnheader', { name: 'Check' })
      const cell = userMarkdown.getByRole('cell', { name: 'Build' })
      await expect(bubble).toHaveCSS('background-color', palette.bubble)
      await expect(bubble).toHaveCSS('color', palette.bubbleText)
      await expect(userMarkdown.locator('p').first()).toHaveCSS('color', palette.bubbleText)
      await expect(userMarkdown.getByRole('link', { name: 'checks' })).toHaveCSS('color', palette.bubbleText)
      await expect(quote).toHaveCSS('color', palette.bubbleText)
      await expect(quote).toHaveCSS('border-inline-start-color', palette.bubbleBorder)
      await expect(cell).toHaveCSS('color', palette.bubbleText)
      await expect(cell).toHaveCSS('border-top-color', palette.bubbleBorder)
      for (const element of [userMarkdown.locator('code'), header]) {
        await expect(element).toBeVisible()
        await expect(element).toHaveCSS('background-color', palette.surface)
        await expect(element).toHaveCSS('color', palette.text)
      }
    }

    await expect(copy).toBeVisible()
    for (const palette of [light, dark]) {
      await page.emulateMedia({ colorScheme: palette.scheme })
      await page.mouse.move(viewport.width - 1, 0)
      const code = page.locator('[data-type=agentMessage] .markdown .text-block')
      await expect(page.locator('html')).toHaveCSS('color-scheme', palette.scheme)
      await expect(page.locator('main')).toHaveCSS('background-color', palette.canvas)
      await expect(page.locator('[data-type=agentMessage] .markdown')).toHaveCSS('color', palette.text)
      await expectUserPalette(palette)
      await expect(code).toHaveCSS('background-color', palette.surface)
      await expect(code).toHaveCSS('color', palette.text)
      await expect(code).toHaveCSS('border-top-color', palette.line)
      await expect(copy).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await expect(copy).toHaveCSS('color', palette.text)
      await expect(copy).toHaveCSS('border-top-width', '0px')
      await expect(link).toHaveCSS('color', palette.link)
      await expect(composer).toHaveCSS('background-color', palette.panel)
      await expect(composer).toHaveCSS('border-top-color', palette.line)
      await expect(draft).toHaveCSS('color', palette.text)
      await expect(send).toBeDisabled()
      await expect(send).toHaveCSS('opacity', '0.55')
      await send.hover()
      await expect(send).toHaveCSS('background-color', palette.primary)
      await draft.fill('Thanks, I will run those checks.')
      await expect(send).toBeEnabled()
      await expect(send).toHaveCSS('background-color', palette.primaryHover)
      await expect(send).toHaveCSS('color', palette.primaryText)
      await draft.clear()

      await copy.hover()
      await expect(copy).toHaveCSS('background-color', palette.highlight)
      await link.focus()
      await page.keyboard.press('Tab')
      await expect(copy).toBeFocused()
      await expect(copy).toHaveCSS('outline-color', 'rgb(58, 131, 247)')
      await expect(copy).toHaveCSS('outline-width', '2px')
      await capture(`${palette.scheme}-conversation`)
      await page.keyboard.press('Tab')
      await expect(code.getByLabel('sh code', { exact: true })).toBeFocused()

      await composer.locator('#pick-model').click()
      const menu = composer.locator('#model-choices')
      await expect(menu).toBeVisible()
      await expect(menu).toHaveCSS('background-color', palette.panel)
      await expect(menu.locator('[aria-pressed="true"]')).toHaveCSS('background-color', palette.highlight)
      await capture(`${palette.scheme}-menu`)
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()

      if (mobile) {
        await page.locator('#show-threads').click()
        await expect(page.locator('#sidebar-backdrop')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.5)')
      }
      await expect(sidebar).toBeVisible()
      await expect(sidebar).toHaveCSS('background-color', palette.canvas)
      await expect(selectedThread).toHaveCSS('background-color', palette.highlight)
      await expect(sidebar.locator('.cwd-group[data-active] .cwd-path')).toHaveCSS('color', palette.muted)
      await otherThread.locator('.thread').hover()
      await expect(otherThread).toHaveCSS('background-color', palette.highlight)
      await expect(otherThread.locator('.thread')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await capture(`${palette.scheme}-sidebar`)

      await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
      await expect(settings).toHaveCSS('background-color', palette.panel)
      await expect(settings).toHaveCSS('color', palette.text)
      expect(await settings.evaluate(node => getComputedStyle(node, '::backdrop').backgroundColor))
        .toBe('rgba(0, 0, 0, 0.5)')
      await expect(settings.locator('#endpoint')).toHaveCSS('background-color', palette.panel)
      await expect(settings.locator('#endpoint')).toHaveCSS('border-top-color', palette.line)
      await expect(settings.locator('fieldset.provider-settings').first()).toHaveCSS('border-top-color', palette.line)
      await expect(settings.locator('.settings-header')).toHaveCSS('border-bottom-color', palette.divider)
      await expect(settings.getByRole('checkbox', { name: 'Use zstd compression when available' }))
        .toHaveCSS('accent-color', palette.primary)
      if (mobile) {
        await expect(settings.locator('.settings-categories [aria-pressed="true"]')).toHaveCSS('background-color', palette.highlight)
      }
      await capture(`${palette.scheme}-settings`)
      await settings.getByRole('button', { name: 'Close settings' }).click()
      if (mobile && await sidebar.isVisible()) await page.locator('#close-sidebar').click()

      fixture.request(`palette-${palette.scheme}`, 'item/commandExecution/requestApproval', {
        threadId: 'alpha', turnId: 'approval-turn', itemId: 'command',
        reason: 'Review the command before continuing.', command: 'npm test', cwd: '/workspace/alpha',
        availableDecisions: ['accept', 'decline'],
      })
      if (!mobile) await page.locator('#approval-dialog').getByRole('button', { name: 'Close' }).click()
      await expect(approval).toBeVisible()
      await expect(approval).toHaveCSS('background-color', palette.panel)
      await expect(approval).toHaveCSS('border-top-color', palette.line)
      await expect(approval.getByLabel('Approval details')).toHaveCSS('background-color', palette.surface)
      if (mobile) {
        const confirm = approval.getByRole('button', { name: 'Confirm decision' })
        await expect(confirm).toBeDisabled()
        await capture(`${palette.scheme}-approval-disabled`)
        await approval.getByRole('radio', { name: 'Approve once' }).check()
        await expect(approval.locator('label:has(:checked)')).toHaveCSS('background-color', palette.highlight)
        await expect(confirm).toBeEnabled()
      }
      await capture(`${palette.scheme}-approval`)
      if (mobile) await approval.getByRole('button', { name: 'Close' }).click()
      fixture.notify('serverRequest/resolved', { requestId: `palette-${palette.scheme}`, threadId: 'alpha' })
      await expect(approval).toBeHidden()
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await expect(page.locator('html')).toHaveCSS('color-scheme', light.scheme)
    await expect(composer).toHaveCSS('background-color', light.panel)
    await expectUserPalette(light)
    expect(fixture.frames.filter(frame => frame.method === 'initialize')).toHaveLength(1)
  })
}

test('renders historical Markdown with safe links and without active HTML or embedded requests', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  const remote = 'https://markdown-test.invalid'
  const externalRequests: string[] = []
  await page.route(`${remote}/**`, route => {
    externalRequests.push(route.request().url())
    return route.abort()
  })
  fixture.setRecentItems([
    { id: 'from-user', type: 'userMessage', content: [{ type: 'text', text: '  # Original\n  **literal**' }] },
    agent([
      '# Rendered heading',
      '',
      'A **bold and *italic*** paragraph with `a < b` and ~~removed~~.',
      'A second line.',
      '',
      '2. Ordered',
      '   - Nested',
      '',
      '> Quoted paragraph',
      '',
      '| Name | Result |',
      '| :--- | ---: |',
      '| Build | **Pass** |',
      '',
      '---',
      '',
      `[Safe link](${remote}/help) [Relative](./help) [Unsafe](javascript:document.title=1)`,
      '[Entity link](javascript&colon;example) [Numeric link](jav&#97;script:example) [Data](data:text/html,example)',
      '',
      `![Remote image](${remote}/markdown.png) <img src="${remote}/html.png" onerror="window.renderedUnsafe=true">`,
      `<iframe src="${remote}/frame"></iframe>`,
      '<script>window.renderedUnsafe=true</script>',
      '',
      '&lt;literal&gt; &copy;',
    ].join('\n')),
  ])
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  const body = page.locator('[data-type=agentMessage] .markdown')
  await expect(body.getByRole('heading', { name: 'Rendered heading' })).toBeVisible()
  await expect(body.locator('strong em')).toHaveText('italic')
  await expect(body.locator('code')).toHaveText('a < b')
  await expect(body.locator('del')).toHaveText('removed')
  await expect(body.locator('br').first()).toBeAttached()
  await expect(body.locator('ol')).toHaveAttribute('start', '2')
  await expect(body.locator('ol ul li')).toHaveText('Nested')
  await expect(body.locator('blockquote')).toHaveText('Quoted paragraph')
  await expect(body.getByRole('columnheader')).toHaveText(['Name', 'Result'])
  await expect(body.getByRole('cell')).toHaveText(['Build', 'Pass'])
  await expect(body.getByRole('separator')).toHaveCount(1)
  const safe = body.getByRole('link', { name: 'Safe link' })
  await expect(safe).toHaveAttribute('href', `${remote}/help`)
  await expect(safe).toHaveAttribute('target', '_blank')
  await expect(safe).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(body.getByRole('link')).toHaveCount(1)
  await expect(body.getByRole('button', { name: 'Relative' })).toBeVisible()
  await expect(body.getByText('Entity link', { exact: true })).toBeVisible()
  await expect(body.getByText('Remote image', { exact: false })).toBeVisible()
  await expect(body.getByText('<literal> ©')).toBeVisible()
  await expect(body.locator('img, iframe, script, [onerror]')).toHaveCount(0)
  expect(await page.evaluate(() => Reflect.get(window, 'renderedUnsafe'))).toBeUndefined()
  expect(externalRequests).toEqual([])
  const user = page.locator('[data-type=userMessage] .markdown')
  await expect(user.getByRole('heading', { name: 'Original' })).toBeVisible()
  await expect(user.locator('strong')).toHaveText('literal')
})

test('preserves incomplete formulas and skips code and currency in saved messages', { tag: ['@markdown', '@history', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  const partial = String.raw`\(\frac{\{x\}}{2}`
  const source = ['The price is $5 and $10.', '', '`$inline$`', '', '```tex', '$$fenced$$', '```', '', partial].join('\n')
  fixture.setRecentItems([agent(source),
    { id: 'result', type: 'commandExecution', command: 'fixture', status: 'completed', aggregatedOutput: '$result$' },
    { id: 'change', type: 'fileChange', status: 'completed', changes: [{ path: 'file.txt', kind: { type: 'add' }, diff: '+$diff$' }] },
  ])
  const mathRequests: string[] = []
  page.on('request', request => { if (mathJaxDirectory.test(request.url())) mathRequests.push(request.url()) })
  await page.goto('/#/thread/alpha')
  const body = page.locator('[data-turn-id=recent] [data-type=agentMessage] .markdown')
  await expect(body.locator('.markdown-math')).toHaveText(partial)
  await expect(body.locator('code')).toHaveText(['$inline$', '$$fenced$$'])
  await expect(body.getByText('The price is $5 and $10.', { exact: true })).toBeVisible()
  await expect(page.locator('[data-type=commandExecution]')).toContainText('$result$')
  await expect(page.locator('[data-type=fileChange]')).toContainText('$diff$')
  expect(mathRequests).toEqual([])
})

test('renders sent and streaming formulas once and copies the original Markdown after reload', {
  tag: ['@markdown', '@history', '@composer', '@persistence'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => {
      Reflect.set(window, 'lastMathCopy', text)
    } } })
  })
  const source = String.raw`**Calculate** $\int_0^1 t\,dt$.`
  const copy = () => page.evaluate(() => Reflect.get(window, 'lastMathCopy'))
  const loads: string[] = []
  page.on('request', request => { if (mathJaxStartup.test(request.url())) loads.push(request.url()) })
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Recent history')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill(source)
  await expect(draft).toHaveValue(source)
  expect(loads).toEqual([])
  await page.getByRole('button', { name: 'Send', exact: true }).click()

  const live = page.locator('[data-turn-id=live]')
  const user = live.locator('[data-type=userMessage]')
  const answer = live.locator('[data-type=agentMessage]')
  await expect(user.locator('mjx-container')).toBeVisible()
  const sent = fixture.frames.find(frame => frame.method === 'turn/start')?.params?.input
  expect(sent).toMatchObject([{ type: 'text', text: source }])
  await user.getByRole('button', { name: 'Copy message text' }).click()
  expect(await copy()).toBe(source)

  const base = { threadId: 'alpha', turnId: 'live', itemId: 'response' }
  const delta = (text: string) => fixture.notify('item/agentMessage/delta', { ...base, delta: text })
  const partial = String.raw`\(\frac{1}{2}`
  delta(partial)
  await expect(answer.locator('.markdown-math')).toHaveText(partial)
  await expect(answer.locator('.markdown-math')).toHaveCSS('overflow-y', 'visible')
  await expect(answer.locator('mjx-container')).toHaveCount(0)
  delta(String.raw`\)`)
  const inline = answer.locator('.markdown-math.math-rendered:not(.math-display)')
  await expect(inline).toBeVisible()
  await expect(inline).toHaveCSS('overflow-y', 'hidden')
  const output = inline.locator('mjx-container')
  await output.evaluate(node => node.setAttribute('data-retained', 'yes'))
  const display = '\n\n$$\n' + String.raw`\begin{pmatrix} 1 & 2 \\ 3 & \sum_i x_i \end{pmatrix}` + '\n$$'
  delta(' with more explanation.' + display)
  await expect(answer.locator('mjx-container')).toHaveCount(2)
  await expect(output).toHaveAttribute('data-retained', 'yes')
  const inlineSize = (formula: Locator) => formula.evaluate(async node => {
    await document.fonts.ready
    const { width, height } = node.getBoundingClientRect()
    return { width, height, verticalOverflow: node.scrollHeight - node.clientHeight }
  })
  const streamedSize = await inlineSize(inline)
  expect(streamedSize.verticalOverflow).toBe(0)
  expect(loads).toHaveLength(1)
  const reply = 'Streamed ' + partial + String.raw`\)` + ' with more explanation.' + display
  await answer.getByRole('button', { name: 'Copy response' }).click()
  expect(await copy()).toBe(reply)

  fixture.setRecentItems([{ id: 'prompt', type: 'userMessage', content: sent }, agent(reply)])
  await page.reload()
  const saved = page.locator('[data-turn-id=recent]')
  await expect(saved.locator('[data-type=userMessage] mjx-container')).toHaveCount(1)
  await expect(saved.locator('[data-type=agentMessage] mjx-container')).toHaveCount(2)
  const savedInline = saved.locator('[data-type=agentMessage] .markdown-math.math-rendered:not(.math-display)')
  await expect(savedInline).toHaveCSS('overflow-y', 'hidden')
  expect(await inlineSize(savedInline)).toEqual(streamedSize)
  await saved.getByRole('button', { name: 'Copy response' }).click()
  expect(await copy()).toBe(reply)
})

test('renders boldsymbol in streamed and saved formulas and copies the original LaTeX', {
  tag: ['@markdown', '@history', '@persistence'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => {
      Reflect.set(window, 'lastMathCopy', text)
    } } })
  })
  const partial = String.raw`\[
|F(\theta)|\leq |\boldsymbol M|\leq1
`
  const closing = String.raw`\]`
  const more = '\n\n' + String.raw`\(\boldsymbol{M}\) and \(\boldsymbol{\theta}\)`
  const source = partial + closing + more

  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Recent history')).toBeVisible()
  const stream = (delta: string) => fixture.notify('item/agentMessage/delta', {
    threadId: 'alpha', turnId: 'bold-math', itemId: 'response', delta,
  })
  const live = page.locator('[data-turn-id=bold-math] [data-type=agentMessage]')
  const boldItalicM = (answer: Locator) => answer.locator('mjx-container[jax="CHTML"] mjx-c').filter({ hasText: /^𝑴$/ })
  stream(partial)
  await expect(live.locator('.markdown-math')).toHaveText(partial)
  await expect(live.locator('mjx-container')).toHaveCount(0)
  stream(closing)
  await expect(boldItalicM(live.locator('.math-display'))).toBeVisible()
  stream(more)

  const expectBoldFormulas = async (answer: Locator) => {
    await expect(answer.locator('mjx-container[jax="CHTML"]')).toHaveCount(3)
    await expect(boldItalicM(answer)).toHaveCount(2)
    await expect(answer.locator('mjx-container mjx-c').filter({ hasText: /^𝜽$/ })).toBeVisible()
    await answer.getByRole('button', { name: 'Copy response' }).click()
    expect(await page.evaluate(() => Reflect.get(window, 'lastMathCopy'))).toBe(source)
  }
  await expectBoldFormulas(live)

  fixture.setRecentItems([agent(source)])
  await page.reload()
  await expectBoldFormulas(page.locator('[data-turn-id=recent] [data-type=agentMessage]'))
})

test('renders both plans and the reasoning summary and forgets retired plan formulas', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Recent history')).toBeVisible()
  const base = { threadId: 'alpha', turnId: 'math-plans' }
  fixture.notify('item/completed', { ...base, item: { id: 'proposal', type: 'plan', text: 'Use $x^2$.' } })
  fixture.notify('item/completed', { ...base, item: { id: 'reasoning', type: 'reasoning', summary: ['Derive $2x$.'], content: [] } })
  fixture.notify('turn/plan/updated', { ...base, explanation: 'Prepare $y$.', plan: [
    { step: 'Read $x$', status: 'inProgress' }, { step: 'Compare $z$', status: 'pending' },
  ] })
  const live = page.locator('[data-turn-id=math-plans]')
  await expect(live.locator('[data-type=plan] mjx-container')).toBeVisible()
  await expect(live.locator('[data-type=reasoning] mjx-container')).toBeAttached()
  const execution = live.locator('.execution-plan')
  await expect(execution.locator('mjx-container')).toHaveCount(3)
  const output = await execution.locator('li').last().locator('[role=math]').elementHandle()
  const registered = () => output!.evaluate(node => (window as MathJaxWindow).MathJax.startup.document.getMathItemsWithin([node]).length)
  expect(await registered()).toBe(1)
  fixture.notify('turn/plan/updated', { ...base, explanation: null, plan: [{ step: 'Read $x$', status: 'inProgress' }] })
  await expect(execution.locator('mjx-container')).toHaveCount(1)
  expect(await registered()).toBe(0)
})

function sharedMarkdown() {
  const quoted = diagramFence('mermaid', flowchart).split('\n').map(line => '> ' + line).join('\n')
  const listed = diagramFence('svg', svgDiagram).split('\n').map((line, index) => (index ? '  ' : '- ') + line).join('\n')
  const inner = ['## Inside the Markdown fence', '', 'Formula $x^2$.', '', diagramFence('mermaid', flowchart), '',
    diagramFence('svg', svgDiagram), '', diagramFence('md', '# Literal nested fence')].join('\n')
  return `${quoted}\n\n${listed}\n\n~~~~md\n${inner}\n~~~~`
}

async function expectSharedMarkdown(target: Locator) {
  for (const diagram of [target.locator('blockquote .diagram-block'), target.locator('li > .diagram-block')]) {
    await diagram.scrollIntoViewIfNeeded()
    await expect(diagram.locator('img')).toBeVisible()
  }
  const preview = target.locator('.markdown-preview-block').filter({ hasText: 'Inside the Markdown fence' })
    .filter({ has: target.page().getByRole('heading', { name: 'Inside the Markdown fence' }) })
  await expect(preview).toHaveCount(1)
  await expect(preview.locator('mjx-container')).toBeVisible()
  await expect(preview.locator('pre:not([hidden]) code')).toHaveText('# Literal nested fence')
  for (const diagram of await preview.locator('.diagram-block').all()) {
    await diagram.scrollIntoViewIfNeeded()
    await expect(diagram.locator('img')).toBeVisible()
  }
}

test('shares rich Markdown across saved message inputs and proposed and execution plans', {
  tag: ['@history', '@composer', '@markdown'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  const input = sharedMarkdown()
  fixture.setRecentItems([
    { id: 'rich-prompt', type: 'userMessage', content: [input, input].map(text => ({ type: 'text', text, text_elements: [] })) },
    { id: 'saved-proposal', type: 'plan', text: input },
    { id: 'reasoning', type: 'reasoning', summary: [input + '\n\n$x^2$'], content: [] },
  ])
  await page.goto('/#/thread/alpha')
  const inputs = page.locator('[data-type=userMessage] .user-text')
  const savedProposal = page.locator('[data-turn-id=recent] [data-type=plan]')
  await expectSharedMarkdown(inputs.first())
  await expectSharedMarkdown(inputs.last())
  await expectSharedMarkdown(savedProposal)
  const reasoning = page.locator('[data-type=reasoning]')
  await expect(reasoning.locator('mjx-container')).toHaveCount(1)
  await expect(reasoning.locator('.diagram-block, .markdown-preview-block')).toHaveCount(0)

  const firstMermaid = inputs.first().locator('blockquote .diagram-block')
  await firstMermaid.getByRole('button', { name: 'Source', exact: true }).click()
  await expect(inputs.last().locator('blockquote').getByRole('button', { name: 'Diagram', exact: true }))
    .toHaveAttribute('aria-pressed', 'true')
  await page.evaluate(() => { location.hash = '/thread/beta' })
  await expect(inputs).toHaveCount(0)
  await page.evaluate(() => { location.hash = '/thread/alpha' })
  await expect(firstMermaid.getByRole('button', { name: 'Source', exact: true })).toHaveAttribute('aria-pressed', 'true')

  const live = { threadId: 'alpha', turnId: 'shared-plan' }
  const proposal = page.locator('[data-turn-id=shared-plan] [data-type=plan]')
  const delta = (delta: string) => fixture.notify('item/plan/delta', { ...live, itemId: 'plan', delta })
  delta(input.slice(0, -2))
  await expect(proposal.locator('pre code').last()).toContainText('~~')
  await expect(proposal.locator('.markdown-preview-block')).toHaveCount(0)
  delta('~~')
  await expectSharedMarkdown(proposal)

  const execution = page.locator('[data-turn-id=shared-plan] .execution-plan')
  const steps = execution.locator('.plan-steps > li > .markdown')
  const update = (explanation: string | null, plan: { step: string; status: string }[]) =>
    fixture.notify('turn/plan/updated', { ...live, explanation, plan })
  update(input, [{ step: input, status: 'inProgress' }, { step: input, status: 'pending' }])
  await expectSharedMarkdown(execution.locator(':scope > .markdown'))
  await expectSharedMarkdown(steps.first())
  await expectSharedMarkdown(steps.last())
  const stepPreview = (step: Locator) => step.locator('.markdown-preview-block > .text-block-heading')
  await stepPreview(steps.first()).getByRole('button', { name: 'Source', exact: true }).click()
  await expect(stepPreview(steps.last()).getByRole('button', { name: 'Preview', exact: true })).toHaveAttribute('aria-pressed', 'true')
  update(null, [{ step: input, status: 'completed' }])
  await expect(steps).toHaveCount(1)
  await expect(execution.locator(':scope > .markdown .markdown-preview-block')).toHaveCount(0)
  await expect(stepPreview(steps.first()).getByRole('button', { name: 'Source', exact: true })).toHaveAttribute('aria-pressed', 'true')
  update(null, [{ step: 'Replacement $y$.', status: 'completed' }])
  await expect(steps.first().locator('mjx-container')).toHaveCount(1)
  await expect(execution.locator('.diagram-block, .markdown-preview-block')).toHaveCount(0)
})

test('falls back to source if loading MathJax fails', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRecentItems([agent(String.raw`Original $\frac{1}{2}$.`)])
  let requests = 0
  await page.route(mathJaxStartup, async route => {
    requests++
    await route.fulfill({ status: 404, body: 'Not found' })
  })
  await page.goto('/#/thread/alpha')
  await expect.poll(() => requests).toBe(1)
  await expect(page.locator('#timeline .markdown-math')).toHaveText(String.raw`$\frac{1}{2}$`)
  fixture.notify('item/agentMessage/delta', { threadId: 'alpha', turnId: 'fallback', itemId: 'response', delta: '$x$' })
  await expect(page.locator('[data-turn-id=fallback] .markdown-math')).toHaveText('$x$')
  await expect(page.locator('#timeline mjx-container')).toHaveCount(0)
  expect(requests).toBe(1)
})

test('restores LaTeX when the local CHTML font fails to load', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRecentItems([agent('$x^2$')])
  let failures = 0
  await page.route(mathJaxFont, async route => {
    failures++
    await route.fulfill({ status: 404, body: 'Not found' })
  })
  await page.goto('/#/thread/alpha')
  await expect.poll(() => failures).toBeGreaterThan(0)
  await expect(page.getByText('$x^2$', { exact: true })).toBeVisible()
  await expect(page.locator('#timeline mjx-container')).toHaveCount(0)
})

test('keeps unsupported, invalid and oversized TeX as source with no active attributes or requests', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  const blocked = [String.raw`\href{https://math.invalid/remote}{x}`, String.raw`\style{background:url(https://math.invalid/remote)}{x}`,
    String.raw`\class{untrusted-class}{x}`, String.raw`\cssId{untrusted-id}{x}`, String.raw`\require{html}`,
    String.raw`\texhtml{<img src="https://math.invalid/remote">}`, String.raw`\unknownMathCommand{x}`, String.raw`\frac{1}`,
    String.raw`\boldsymbol{\unknownMathCommand{x}}`, String.raw`\boldsymbol{\require{html}}`,
    String.raw`\mmlToken{mi}[href="https://math.invalid/remote"]{x}`, String.raw`\pmod{x}`.repeat(501), 'x'.repeat(5121)]
  fixture.setRecentItems([agent([...blocked.map(tex => `$${tex}$`), '$\\sqrt{2}$'].join('\n\n'))])
  const requests: string[] = []
  const logged: string[] = []
  page.on('request', request => requests.push(request.url()))
  page.on('console', message => logged.push(message.text()))
  await page.goto('/#/thread/alpha')
  const body = page.locator('[data-turn-id=recent] .markdown')
  await expect(body.locator('mjx-container')).toHaveCount(1)
  await expect(body.locator('.markdown-math:not(.math-rendered)')).toHaveText(blocked.map(tex => `$${tex}$`))
  await expect(body.locator('a, img, iframe, .untrusted-class, #untrusted-id, [style*="math.invalid"]')).toHaveCount(0)
  expect(requests.filter(url => new URL(url).host !== new URL(page.url()).host && url !== markedUrl)).toEqual([])
  expect(logged.join('\n')).not.toMatch(/math\.invalid|unknownMathCommand|untrusted-id/)
})

test('renders inline formulas without vertical scroll, clipping or overlapping lines', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  const formulas = [
    'x + y', 'x_i', 'x^2',
    String.raw`\frac{a}{b}`, String.raw`\int_0^1 f(x)\,dx`,
    String.raw`\sum_{i=0}^{n} x_i`, String.raw`\sqrt{1 + x^2}`,
  ]
  const paragraph = (content: string) => `**Above gyp**  \nBefore ${content} after.  \nBefore ${content} after.  \n**Below bdf**`
  fixture.setRecentItems([agent([paragraph('x'), ...formulas.map(tex => paragraph(`$${tex}$`))].join('\n\n'))])
  await page.goto('/#/thread/alpha')
  const paragraphs = page.locator('[data-turn-id=recent] .markdown p')
  const rendered = paragraphs.locator('.markdown-math.math-rendered')
  await expect(rendered).toHaveCount(formulas.length * 2)
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  const lineSpans = await paragraphs.evaluateAll(nodes => nodes.map(node => {
    const [above, below] = Array.from(node.querySelectorAll('strong'), marker => marker.getBoundingClientRect())
    return below.top - above.top
  }))

  for (const [index, tex] of formulas.entries()) {
    const sample = paragraphs.nth(index + 1)
    const inline = sample.locator('.markdown-math.math-rendered')
    for (const formula of await inline.all()) {
      await expect(formula, tex).toHaveCSS('overflow-y', 'hidden')
      const geometry = await formula.evaluate(node => {
        const wrapper = node.getBoundingClientRect()
        const math = node.querySelector('mjx-math')!.getBoundingClientRect()
        return {
          horizontalOverflow: node.scrollWidth - node.clientWidth,
          verticalOverflow: node.scrollHeight - node.clientHeight,
          clearance: Math.min(math.left - wrapper.left, wrapper.right - math.right,
            math.top - wrapper.top, wrapper.bottom - math.bottom),
        }
      })
      expect(geometry.horizontalOverflow, tex).toBe(0)
      expect(geometry.verticalOverflow, tex).toBe(0)
      expect(geometry.clearance, tex).toBeGreaterThan(0)
    }
    const gaps = await sample.evaluate(node => {
      const boxes = Array.from(node.querySelectorAll('strong, mjx-math'), line => line.getBoundingClientRect())
      return boxes.slice(1).map((box, line) => box.top - boxes[line].bottom)
    })
    expect(Math.min(...gaps), tex).toBeGreaterThanOrEqual(0)
    expect(Math.abs(lineSpans[index + 1] - lineSpans[0]), tex).toBeLessThanOrEqual(1)
  }
})

for (const width of [320, 1280]) {
  test(`keeps equation tables and display formulas free of vertical scrolling at ${width}px`, {
    tag: ['@markdown', '@history', ...(width < 768 ? ['@mobile'] : [])],
  }, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 })
    const fixture = await installFixture(page)
    const fraction = String.raw`\frac{a}{b}`
    const binomial = String.raw`\binom{n}{k}`
    const wideFraction = String.raw`\frac{${'x + '.repeat(65)}y}{b}`
    const formulaTable = (tex: string) => ['| Step | Value |', '| --- | --- |', '| Start | A |', `| End | $${tex}$ |`].join('\n')
    const columns = Array.from({ length: 16 }, (_, index) => `Column ${index + 1}`)
    const wideTable = [columns.join(' | '), columns.map(() => '---').join(' | '), columns.join(' | ')].join('\n')
    fixture.setRecentItems([agent([
      formulaTable('x_{i_j}'), formulaTable(fraction),
      `$$${fraction}$$`, `$$${binomial}$$`, `$$${wideFraction}$$`,
      `Before $${fraction}$ after.`, '| Name | Value |\n| --- | --- |\n| Plain | Text |', wideTable,
    ].join('\n\n'))])
    await page.goto('/#/thread/alpha')
    const message = page.locator('[data-turn-id=recent] .markdown')
    const tables = message.getByRole('region', { name: 'Markdown table' })
    const display = message.locator('.math-display.math-rendered')
    const inline = message.locator('p .math-rendered')
    await expect(tables).toHaveCount(4)
    await expect(message.locator('.math-rendered mjx-math')).toHaveCount(6)
    await page.evaluate(() => document.fonts.ready.then(() => undefined))

    const regions = [
      ['final-row subscript', tables.nth(0)], ['final-row fraction', tables.nth(1)],
      ['display fraction', display.nth(0)], ['display binomial', display.nth(1)],
      ['long display fraction', display.nth(2), true], ['inline fraction in prose', inline],
      ['plain table', tables.nth(2)], ['wide plain table', tables.nth(3), true],
    ] as const
    for (const [name, region, scrollsHorizontally] of regions) {
      const geometry = await region.evaluate(node => {
        const bounds = node.getBoundingClientRect()
        const content = node.querySelector('table, mjx-math')!
        const start = content.getBoundingClientRect()
        node.scrollTop = node.scrollHeight
        const { clientHeight, scrollHeight, scrollTop } = node
        node.scrollTop = 0
        node.scrollLeft = node.scrollWidth
        const scrollLeft = node.scrollLeft
        const end = content.getBoundingClientRect()
        node.scrollLeft = 0
        return {
          clientHeight, scrollHeight, scrollTop, scrollLeft,
          verticalClearance: Math.min(start.top - bounds.top, bounds.top + clientHeight - start.bottom),
          horizontalClearance: Math.min(start.left - bounds.left, bounds.left + node.clientWidth - end.right),
        }
      })
      expect.soft([geometry.scrollHeight, geometry.scrollTop], `${name} vertical scroll`).toEqual([geometry.clientHeight, 0])
      // Integer scroll dimensions can round by a fraction of a pixel.
      expect(geometry.verticalClearance, `${name} vertical clearance`).toBeGreaterThan(-1)
      expect(geometry.horizontalClearance, `${name} horizontal clearance`).toBeGreaterThan(-1)
      if (scrollsHorizontally) expect(geometry.scrollLeft, name).toBeGreaterThan(0)
      else expect(geometry.scrollLeft, name).toBe(0)
    }

    for (const table of [tables.nth(0), tables.nth(1)]) {
      const clearance = await table.locator('tbody tr').evaluateAll(rows => {
        const [previous, last] = rows.map(row => row.getBoundingClientRect())
        const math = rows[1].querySelector('mjx-math')!.getBoundingClientRect()
        const wrapper = rows[1].querySelector('.math-rendered')!.getBoundingClientRect()
        return Math.min(last.top - previous.bottom, math.top - Math.max(last.top, wrapper.top),
          Math.min(last.bottom, wrapper.bottom) - math.bottom)
      })
      expect(clearance).toBeGreaterThanOrEqual(0)
    }
    const inlineGeometry = await inline.evaluate(node => {
      const style = getComputedStyle(node)
      return { margin: parseFloat(style.marginBlockStart), fontSize: parseFloat(style.fontSize) }
    })
    expect(inlineGeometry.margin).toBe(-.5 * inlineGeometry.fontSize)
    await expect(tables.nth(2).getByRole('cell')).toHaveText(['Plain', 'Text'])
    for (const container of [page.locator('#scroll'), page.locator('body'), page.locator('html')]) {
      expect(await container.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
    }
  })
}

test('scrolls long formulas inside the conversation at 320px and persists the display setting', {
  tag: ['@markdown', '@history', '@mobile', '@persistence'],
}, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 })
  await page.emulateMedia({ colorScheme: 'light' })
  const fixture = await installFixture(page)
  const tex = 'x + '.repeat(50) + 'y'
  const inlineSource = `$${tex}$`
  const displaySource = `$$${tex}$$`
  fixture.setRecentItems([agent(`Before ${inlineSource} after.\n\n${displaySource}`)])
  const requested: string[] = []
  page.on('request', request => { if (mathJaxDirectory.test(request.url())) requested.push(request.url()) })
  await page.goto('/#/thread/alpha')
  const rendered = page.locator('#timeline .markdown-math.math-rendered')
  const inline = rendered.and(page.locator(':not(.math-display)'))
  const display = rendered.and(page.locator('.math-display'))
  await expect(inline).toBeVisible()
  await expect(inline).toHaveCSS('overflow-y', 'hidden')
  await expect(display).toBeVisible()
  await expect(display).toHaveCSS('display', 'block')
  await expect(display).toHaveCSS('overflow-y', 'auto')
  for (const formula of [inline, display]) {
    await expect(formula).toHaveCSS('overflow-x', 'auto')
    expect(await formula.evaluate(node => {
      node.scrollLeft = node.scrollWidth
      return node.scrollLeft
    })).toBeGreaterThan(0)
  }
  for (const container of [page.locator('#scroll'), page.locator('html')]) {
    expect(await container.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
  }
  expect(await page.locator('html').evaluate(node => node.scrollWidth)).toBe(320)
  const color = () => display.locator('mjx-math').evaluate(node => getComputedStyle(node).color)
  const light = await color()
  await page.emulateMedia({ colorScheme: 'dark' })
  expect(await color()).not.toBe(light)

  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await page.getByRole('button', { name: 'History & Attachments', exact: true }).click()
  const toggle = page.getByRole('checkbox', { name: 'Render math formulas in conversations' })
  await expect(toggle).toBeChecked()
  await toggle.uncheck()
  await page.getByRole('button', { name: 'Close settings', exact: true }).click()
  await expect(page.locator('#timeline .markdown-math')).toHaveText([inlineSource, displaySource])
  await expect(rendered).toHaveCount(0)
  const firstLoad = requested.length
  await page.reload()
  await expect(page.locator('#timeline .markdown-math')).toHaveText([inlineSource, displaySource])
  await expect(rendered).toHaveCount(0)
  expect(requested).toHaveLength(firstLoad)
})

for (const transition of ['thread switch', 'disconnect', 'Standby'] as const) {
  test(`discards asynchronous formula results during ${transition}`, { tag: ['@markdown', '@history', '@connection'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    fixture.setRecentItems([agent('Saved $x$.')])
    await page.goto('/#/thread/alpha')
    await expect(page.locator('[data-turn-id=recent] mjx-container')).toBeVisible()
    const delayed = await page.evaluateHandle(() => {
      const api = (window as MathJaxWindow).MathJax
      const typeset = api.typesetPromise.bind(api)
      const state: { output?: HTMLElement; release?: () => void; count(): number } = {
        count: () => state.output ? api.startup.document.getMathItemsWithin([state.output]).length : 0,
      }
      api.typesetPromise = async (nodes: HTMLElement[]) => {
        await typeset(nodes)
        api.typesetPromise = typeset
        state.output = nodes[0]
        await new Promise<void>(resolve => { state.release = resolve })
      }
      return state
    })
    const pending = page.locator('[data-turn-id=late-math] .markdown-math')
    fixture.notify('item/agentMessage/delta', { threadId: 'alpha', turnId: 'late-math', itemId: 'reply', delta: '$y$' })
    await expect(pending).toHaveText('$y$')
    await expect.poll(() => delayed.evaluate(state => state.count())).toBe(1)
    const original = await pending.elementHandle()
    if (transition === 'Standby') await enterStandbyFromSidebar(page)
    else if (transition === 'disconnect') {
      await fixture.sockets.at(-1)!.close({ code: 1011 })
      await expect(page.locator('#status')).toHaveAttribute('data-state', 'disconnected')
    } else {
      await page.getByRole('link', { name: /Beta/ }).click()
      await expect(pending).toHaveCount(0)
    }
    await delayed.evaluate(state => state.release!())
    await expect.poll(() => delayed.evaluate(state => state.count())).toBe(0)
    expect(await original!.evaluate(node => !!node.querySelector('mjx-container'))).toBe(false)
    if (transition === 'Standby') {
      await page.locator('#resume').click()
      await expect(pending.locator('mjx-container')).toBeVisible()
    }
  })
}

test('preserves the reading position and follows the bottom as formulas change message height', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  const matrix = '$$\\begin{matrix}' + new Array(16).fill('x').join('\\\\') + '\\end{matrix}$$'
  fixture.setRecentItems([agent(matrix + '\n\n**Reading anchor**\n\n' + 'Extra history line.\n\n'.repeat(85))])
  const release = Promise.withResolvers<void>()
  await page.route(mathJaxStartup, async route => {
    await release.promise
    await route.continue()
  })
  await page.goto('/#/thread/alpha')
  const anchor = page.locator('#timeline strong').getByText('Reading anchor', { exact: true })
  await expect(anchor).toBeAttached()
  const top = await anchor.evaluate(node => {
    const scroll = node.closest('#scroll')!
    scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 8
    return node.getBoundingClientRect().top
  })
  release.resolve()
  await expect(page.locator('#timeline mjx-container')).toBeAttached()
  expect(Math.abs(await anchor.evaluate(node => node.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(1)

  const scroll = page.locator('#scroll')
  await scroll.evaluate(node => { node.scrollTop = node.scrollHeight })
  fixture.notify('item/agentMessage/delta', { threadId: 'alpha', turnId: 'bottom-math', itemId: 'reply', delta: matrix })
  await expect(page.locator('[data-turn-id=bottom-math] mjx-container')).toBeVisible()
  await expect.poll(() => scroll.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(1)
})

const diagramFence = (language: string, code: string) => '\x60\x60\x60' + language + '\n' + code + '\n\x60\x60\x60'
const flowchart = 'flowchart LR\n  A[開始] --> B[完了]'
const sequence = 'sequenceDiagram\n  participant A as 利用者\n  participant B as サーバー\n  A->>B: こんにちは'
const svgDiagram = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800"><title>Colored shapes</title>'
  + '<defs><linearGradient id="palette"><stop stop-color="#127dbc"/></linearGradient>'
  + '<marker id="tip" markerWidth="10" markerHeight="10" refX="5" refY="5"><path d="M0 0L10 5L0 10Z"/></marker>'
  + '<circle id="dot" cx="12" cy="12" r="8"/></defs>'
  + '<rect width="1200" height="800" fill="url(#palette)"/><path d="M20 20H100" marker-end="url(#tip)"/>'
  + '<use href="#dot"/><text x="35" y="55">Color</text></svg>'
const animatedDiagram = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 150 60">'
  + '<style>@keyframes tint { to { fill: blue; } } circle { animation: tint 1s infinite; }</style>'
  + '<path id="track" d="M10 5 L100 5"/><circle cx="10" cy="15" r="5">'
  + '<animate attributeName="cx" values="10;30;10" dur="1s" repeatCount="indefinite"/>'
  + '<animateTransform attributeName="transform" type="translate" values="0 0;10 0" dur="1s"/>'
  + '<animateMotion dur="1s"><mpath xlink:href="#track"/></animateMotion></circle></svg>'

async function diagramSvg(image: Locator) {
  await image.scrollIntoViewIfNeeded()
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0)
  return image.evaluate(async (node: HTMLImageElement) => (await fetch(node.src)).text())
}

type PaintProbe = [selector: string, property: string]

async function inspectDiagramPaint(image: Locator, probes: PaintProbe[]) {
  await diagramSvg(image)
  return image.evaluate(async (node: HTMLImageElement, probes) => {
    // Inspect the validated standalone SVG in a scriptless frame, away from WebUI styles.
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-same-origin')
    frame.style.cssText = 'position: fixed; width: 1px; height: 1px; opacity: 0; pointer-events: none'
    const ready = new Promise<void>(resolve => { frame.onload = () => resolve() })
    frame.src = node.src
    document.body.append(frame)
    try {
      await ready
      const root = frame.contentDocument!.documentElement
      const read = (element: Element, property: string) => frame.contentWindow!.getComputedStyle(element).getPropertyValue(property)
      return {
        viewBox: root.getAttribute('viewBox'),
        values: probes.map(([selector, property]) =>
          (selector === ':root' ? [root] : [...root.querySelectorAll(selector)]).map(node => read(node, property))),
        geometry: [...root.querySelectorAll('g.node, .node .label-container, .edgePaths path')].map(element =>
          ['transform', 'x', 'y', 'width', 'height', 'd', 'points', 'cx', 'cy', 'r'].map(name => element.getAttribute(name))),
      }
    } finally {
      frame.remove()
    }
  }, probes)
}

const japanesePaletteFlow = `flowchart TD
  subgraph intake["依頼の受付"]
    direction LR
    A["生成依頼"] -->|確認| B{"入力は有効？"}
    B -->|はい| C["結果を返す"]
    B -->|いいえ| D["入力エラーを返す"]
    C -.-> E["進捗イベントを配信"]
  end
  classDef decision fill:#FFF2CC,stroke:#946200,color:#332400,stroke-width:2px
  classDef success fill:#D9F2E4,stroke:#23734A,color:#123925,stroke-width:2px
  classDef failure fill:#FCE0E0,stroke:#A63737,color:#551D1D,stroke-width:2px
  classDef notice fill:#E5ECFF,stroke:#4967AE,color:#1D3263,stroke-dasharray:5 3
  class B decision
  class C success
  class D failure
  class E notice`

const palettes = {
  light: { canvas: 'rgba(0, 0, 0, 0)', group: '#FFFFDE', node: '#ECECFF', border: '#9370DB', text: '#333333' },
  dark: { canvas: 'rgb(0, 0, 0)', group: '#1C1B02', node: '#20202D', border: '#7A57BF', text: '#A4A4A4' },
}
const authoredFills = ['#FFF2CC', '#D9F2E4', '#FCE0E0', '#E5ECFF']
const authoredText = ['#332400', '#123925', '#551D1D', '#1D3263']

function cssRgb(hex: string) {
  return `rgb(${hex.slice(1).match(/../g)!.map(value => parseInt(value, 16)).join(', ')})`
}

for (const width of [1280, 390, 320]) {
  test(`matches the Japanese Mermaid palette and updates the enlarged diagram at ${width}px`, {
    tag: ['@markdown', '@history', ...(width < 768 ? ['@mobile'] : [])],
  }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    await page.emulateMedia({ colorScheme: 'light' })
    const fixture = await installFixture(page)
    await optInToMermaid(page)
    fixture.setRecentItems([agent(diagramFence('mermaid', japanesePaletteFlow))])
    await page.goto('/#/thread/alpha')
    const block = page.locator('[data-turn-id=recent] .diagram-block')
    const image = block.locator('img')
    const base: [string, string, keyof typeof palettes.light][] = [
      [':root', 'background-color', 'canvas'],
      ['.cluster > rect', 'fill', 'group'],
      ['.cluster-label .text-inner-tspan', 'fill', 'text'],
      ['.node[id*="-A-"] .label-container', 'fill', 'node'],
      ['.node[id*="-A-"] .label-container', 'stroke', 'border'],
      ['.node[id*="-A-"] .text-inner-tspan', 'fill', 'text'],
      ['.flowchart-link', 'stroke', 'text'],
      ['marker path.arrowMarkerPath', 'stroke', 'text'],
    ]
    const classes = ['decision', 'success', 'failure', 'notice']
    const classSelectors = classes.map(name => `.node.${name}`)
    const probes: PaintProbe[] = [
      ...base.map(([selector, property]): PaintProbe => [selector, property]),
      ...classSelectors.flatMap((selector): PaintProbe[] => [
        [`${selector} .label-container`, 'fill'], [`${selector} .label-container`, 'stroke'],
        [`${selector} .text-inner-tspan`, 'fill'],
      ]),
      ['.node.notice .label-container', 'stroke-dasharray'],
      ['.node.decision .label-container', 'stroke-width'],
      ['.node .label-container', 'filter'],
      ['.edgeLabel rect.background', 'opacity'],
    ]
    async function verify(target: Locator, theme: keyof typeof palettes) {
      const result = await inspectDiagramPaint(target, probes)
      const palette = palettes[theme]
      for (const [index, [, , key]] of base.entries()) {
        expect(result.values[index].length, base[index].join(' ')).toBeGreaterThan(0)
        expect(new Set(result.values[index])).toEqual(new Set([key === 'canvas' ? palette.canvas : cssRgb(palette[key])]))
      }
      const borders = ['#946200', '#23734A', '#A63737', '#4967AE']
      expect(result.values.slice(base.length, -4).flatMap(values => [...new Set(values)])).toEqual(borders.flatMap((border, index) =>
        [authoredFills[index], border, authoredText[index]].map(cssRgb)))
      expect(result.values.slice(-4, -2)).toEqual([['5px, 3px'], ['2px']])
      const shadow = cssRgb(theme === 'light' ? '#B9B9B9' : '#404040')
      expect(result.values.at(-2)?.some(filter => filter.includes('drop-shadow(' + shadow))).toBe(true)
      expect(new Set(result.values.at(-1))).toEqual(new Set(['0.5']))
      return result
    }
    const light = await verify(image, 'light')
    expect(await image.evaluate((node: HTMLImageElement) => node.getBoundingClientRect().width)).toBe(
      await image.evaluate((node: HTMLImageElement) => node.naturalWidth))
    if (width < 768) {
      const preview = block.getByRole('region', { name: 'Diagram preview' })
      await preview.focus()
      await page.keyboard.press('ArrowRight')
      await expect.poll(() => preview.evaluate(node => node.scrollLeft)).toBeGreaterThan(0)
    }
    const lightUrl = await image.getAttribute('src')
    await block.getByRole('button', { name: 'Enlarge diagram' }).click()
    const dialog = page.getByRole('dialog', { name: 'Enlarged diagram' })
    const enlarged = dialog.locator('img')
    await expect(enlarged).toHaveAttribute('src', lightUrl!)
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(enlarged).not.toHaveAttribute('src', lightUrl!)
    const dark = await verify(enlarged, 'dark')
    expect(dark.viewBox).toBe(light.viewBox)
    expect(dark.geometry).toEqual(light.geometry)
    await page.keyboard.press('Escape')
    expect(await verify(image, 'dark')).toEqual(dark)
    await block.getByRole('button', { name: 'Source', exact: true }).click()
    await expect(block.locator('pre')).toHaveText(japanesePaletteFlow + '\n')
    await block.getByRole('button', { name: 'Diagram', exact: true }).click()
    expect(await verify(image, 'dark')).toEqual(dark)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
  })
}

test('preserves authored Mermaid colors even when they match default paint', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const source = `flowchart LR
    A[Override] --> B[Dark with poor contrast] --> C[Dark with readable text]
    D[No fill] --> E[Transparent] --> F[Translucent]
    G[Below threshold] --> H[Above threshold] --> I[Fill opacity]
    J[Default text on authored white]
    classDef example fill:#FFF2CC,stroke:#946200,color:navy,stroke-width:3px,stroke-dasharray:6 4
    class A example
    style A fill:orange,color:#221100,stroke:teal
    style B fill:navy,color:black
    style C fill:#121212,color:#c0c0c0
    style D fill:none
    style E fill:transparent
    style F fill:#ffffff80
    style G fill:#ececff,color:#333333,stroke:#9370db
    style H fill:#767676,color:black
    style I fill:white,fill-opacity:0.5
    style J fill:white
    linkStyle 0 stroke:#333333
    linkStyle 1 stroke:#ff00ab`
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  fixture.setRecentItems([agent(diagramFence('mermaid', source))])
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/#/thread/alpha')
  const image = page.locator('[data-turn-id=recent] .diagram-block img')
  const shapes = [...'ABCDEFGHIJ'].map(id => `.node[id*="-${id}-"] .label-container`)
  const probes: PaintProbe[] = [
    ...shapes.map((selector): PaintProbe => [selector, 'fill']),
    ...[...'ABCGH'].map((id): PaintProbe => [`.node[id*="-${id}-"] .text-inner-tspan`, 'fill']),
    [shapes[0], 'stroke'], [shapes[0], 'stroke-width'], [shapes[0], 'stroke-dasharray'], [shapes[8], 'fill-opacity'],
    ['.node[id*="-A-"] text', 'fill'], ['.node[id*="-J-"] .text-inner-tspan', 'fill'],
    [shapes[6], 'stroke'], ['.flowchart-link', 'stroke'], ['marker[id$="__333333"] :is(path, polygon)', 'fill'],
  ]
  const light = await inspectDiagramPaint(image, probes)
  const lightUrl = await image.getAttribute('src')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(image).not.toHaveAttribute('src', lightUrl!)
  const dark = await inspectDiagramPaint(image, probes)
  const commonFills = ['#000080', '#121212'].map(cssRgb).concat('none', 'rgba(0, 0, 0, 0)', 'rgba(255, 255, 255, 0.5)')
  for (const [result, defaultText] of [[light, '#333333'], [dark, '#767676']] as const) {
    const expected = [
      cssRgb('#FFA500'), ...commonFills, ...['#ECECFF', '#767676', '#FFFFFF', '#FFFFFF'].map(cssRgb),
      ...['#000080', '#000000', '#C0C0C0', '#333333', '#000000'].map(cssRgb),
      cssRgb('#008080'), '3px', '6px, 4px', '0.5', cssRgb('#221100'), cssRgb(defaultText), cssRgb('#9370DB'),
    ]
    expect(result.values.slice(0, -2).flatMap(values => [...new Set(values)])).toEqual(expected)
    expect(result.values.at(-2)?.slice(0, 2)).toEqual(['#333333', '#FF00AB'].map(cssRgb))
    expect(result.values.at(-1)).toEqual([cssRgb('#333333')])
  }
})

const paletteExamples: { type: string; source: string; probes: PaintProbe[] }[] = [
  {
    type: 'sequence',
    source: `sequenceDiagram
      actor A as Alice
      participant B as Bob
      rect rgba(189, 189, 189, 0.5)
      A->>B: Hello
      Note over A,B: A note
      end`,
    probes: [['rect.actor', 'fill'], ['rect.actor', 'stroke'], ['rect.rect', 'fill']],
  },
  {
    type: 'class',
    source: `classDiagram
      class Base {
        +String id
      }
      Base <|-- Derived : inherits
      style Derived fill:#FFF2CC,stroke:red,color:navy`,
    probes: [['.node[id*="Base"] .outer-path path[stroke="none"]', 'fill'], ['.relation', 'stroke'],
      ['.node[id*="Derived"] .outer-path path[stroke="none"]', 'fill']],
  },
  {
    type: 'ER',
    source: `erDiagram
      CUSTOMER ||--o{ ORDER : places
      CUSTOMER {
        string id PK
      }
      ORDER {
        string id PK
      }
      style ORDER fill:#ececff`,
    probes: [['.node[id*="CUSTOMER"] .outer-path path[stroke="none"]', 'fill'], ['.relationshipLine', 'stroke'],
      ['.node[id*="ORDER"] .outer-path path[stroke="none"]', 'fill']],
  },
  {
    type: 'state',
    source: `stateDiagram-v2
      [*] --> Idle
      Idle --> Running : start
      state Running {
        [*] --> Busy
        Busy --> [*]
      }
      classDef custom fill:#FFF2CC,stroke:red,color:navy
      class Idle custom`,
    probes: [['.statediagram-cluster .inner', 'fill'], ['.transition', 'stroke'], ['.node.custom .label-container', 'fill']],
  },
  {
    type: 'quadrant',
    source: `quadrantChart
      title Chart
      x-axis Low --> High
      y-axis Low --> High
      A: [0.2, 0.4] color: #ececff, stroke-color: #9370db, stroke-width: 2px
      B: [0.7, 0.8]`,
    probes: [['.quadrant rect', 'fill'], ['.border line', 'stroke'], ['.data-point > circle[fill="#ececff"]', 'fill']],
  },
  {
    type: 'packet',
    source: 'packet-beta\n  0-7: "Header"\n  8-15: "Body"',
    probes: [['.packetBlock', 'fill'], ['.packetBlock', 'stroke']],
  },
]

for (const { type, source, probes } of paletteExamples) {
  test(`themes Mermaid ${type} shapes, text and lines in both OS schemes`, { tag: ['@markdown', '@history'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    await optInToMermaid(page)
    fixture.setRecentItems([agent(diagramFence('mermaid', source))])
    await page.emulateMedia({ colorScheme: 'light' })
    await page.goto('/#/thread/alpha')
    const image = page.locator('[data-turn-id=recent] .diagram-block img')
    const light = await inspectDiagramPaint(image, probes)
    const lightUrl = await image.getAttribute('src')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(image).not.toHaveAttribute('src', lightUrl!)
    const dark = await inspectDiagramPaint(image, probes)
    expect(dark.viewBox).toBe(light.viewBox)
    expect(dark.geometry).toEqual(light.geometry)
    expect(light.values.every(values => values.length)).toBe(true)
    expect(dark.values[0]).not.toEqual(light.values[0])
    expect(dark.values[1]).not.toEqual(light.values[1])
    if (probes.length > 2) expect(dark.values[2]).toEqual(light.values[2])
  })
}

test('keeps Mermaid pie and XY series and legend colors aligned in both OS schemes', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const pie = 'pie showData\n' + Array.from({ length: 10 }, (_, index) => `  "Series ${index}" : ${index + 10}`).join('\n')
  // The first bar is unnamed, so there is no legend marker for that series.
  const xy = `xychart
  x-axis [One, Two, Three]
  y-axis 0 --> 40
  bar [10, 20, 25]
  line "First line" [12, 22, 35]
  bar "Second bar" [14, 16, 36]
  line "Second line" [8, 15, 17]`
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  fixture.setRecentItems([agent([pie, xy].map(source => diagramFence('mermaid', source)).join('\n\n'))])
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/#/thread/alpha')
  const blocks = page.locator('[data-turn-id=recent] .diagram-block')
  const pieImage = blocks.nth(0).locator('img')
  const xyImage = blocks.nth(1).locator('img')
  for (const theme of ['light', 'dark'] as const) {
    if (theme === 'dark') {
      const [pieUrl, xyUrl] = await Promise.all([pieImage.getAttribute('src'), xyImage.getAttribute('src')])
      await page.emulateMedia({ colorScheme: theme })
      await expect(pieImage).not.toHaveAttribute('src', pieUrl!)
      await expect(xyImage).not.toHaveAttribute('src', xyUrl!)
    }
    const pie = await inspectDiagramPaint(pieImage, [
      ['.pieCircle', 'fill'], ['.legend rect', 'fill'], ['.slice', 'fill'], ['.pieCircle', 'opacity'],
    ])
    const [slices, keys, labels, opacity] = pie.values
    expect(slices).toHaveLength(10)
    expect(slices).toEqual(keys)
    expect(new Set(opacity)).toEqual(new Set(['0.7']))
    expect(slices.slice(0, 2)).toEqual([palettes[theme].node, palettes[theme].group].map(cssRgb))
    if (theme === 'dark') {
      for (const [index, foreground] of labels.entries()) {
        const effective = slices[index].match(/\d+/g)!.map(value => Math.round(Number(value) * 0.7))
        assertColorContrast(foreground, `rgb(${effective.join(', ')})`)
      }
    }
    const xy = await inspectDiagramPaint(xyImage, [
      ['.bar-plot-0 rect', 'fill'], ['.line-plot-1 path', 'stroke'],
      ['.bar-plot-2 rect', 'fill'], ['.line-plot-3 path', 'stroke'],
      ['.legend .markers rect', 'fill'], ['.legend .markers path', 'stroke'],
      ['.main > .background', 'fill'], ['.axis-line path', 'stroke'],
    ])
    const [unnamed, firstLine, namedBar, secondLine, barKey, lineKeys, background, axis] =
      xy.values.map(colors => [...new Set(colors)])
    expect(unnamed).toEqual([cssRgb(palettes[theme].node)])
    expect(barKey).toEqual(namedBar)
    expect(lineKeys).toEqual([...firstLine, ...secondLine])
    expect(background).toEqual([cssRgb(theme === 'light' ? '#FFFFFF' : '#000000')])
    expect(axis).toEqual([cssRgb(theme === 'light' ? '#131300' : '#C7C8AB')])
    if (theme === 'light') expect([firstLine[0], namedBar[0], secondLine[0]]).toEqual(
      ['#8493A6', '#FFC3A0', '#DCDDE1'].map(cssRgb))
  }
})

function assertColorContrast(foreground: string, background: string) {
  const luminance = (paint: string) => {
    const channels = paint.match(/\d+/g)!.map(Number).map(value => value / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
  }
  const light = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
  expect((light[0] + 0.05) / (light[1] + 0.05)).toBeGreaterThanOrEqual(4.5)
}

test('displays Mermaid Gantt statuses and rotates milestones about their center in both OS schemes', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const gantt = `gantt
    title Schedule
    dateFormat YYYY-MM-DD
    excludes weekends
    section First
    Normal work :normal, 2026-12-01, 5d
    Active :active, current, 2026-12-01, 5d
    Done :done, finished, 2026-12-01, 5d
    Critical :crit, critical, 2026-12-01, 5d
    Active critical :crit, active, both, 2026-12-01, 5d
    Done critical :crit, done, closed, 2026-12-01, 5d
    section Second
    Milestone :milestone, mark, 2026-12-08, 0d`
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  fixture.setRecentItems([agent(diagramFence('mermaid', gantt))])
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/#/thread/alpha')
  const image = page.locator('[data-turn-id=recent] .diagram-block img')
  for (const theme of ['light', 'dark'] as const) {
    if (theme === 'dark') {
      const lightUrl = await image.getAttribute('src')
      await page.emulateMedia({ colorScheme: theme })
      await expect(image).not.toHaveAttribute('src', lightUrl!)
    }
    const result = await inspectDiagramPaint(image, [
      ['rect.task', 'fill'], ['rect.task', 'stroke'], ['text.taskText', 'fill'],
      ['rect.section0', 'fill'], ['rect.exclude-range', 'fill'], ['.grid .tick text', 'fill'],
      ['rect.milestone', 'transform'], ['rect.milestone', 'transform-origin'],
    ])
    const [fills, borders, text, section, excluded, ticks, [matrix], [origin]] = result.values
    expect(fills).toHaveLength(7)
    expect(new Set(fills.slice(0, 4)).size).toBe(4)
    expect(fills[3]).toBe(cssRgb(theme === 'light' ? '#FF0000' : '#B70000'))
    expect(fills[6]).toBe(fills[0])
    expect(borders).toHaveLength(7)
    expect(text).toHaveLength(6)
    if (theme === 'dark') text.forEach((color, index) => assertColorContrast(color, fills[index]))
    expect(section[0]).toMatch(/^rgba\(/)
    expect(excluded).toHaveLength(1)
    expect(new Set(ticks)).toEqual(new Set([cssRgb(palettes[theme].text)]))
    const transform = matrix.match(/^matrix\((.+)\)$/)?.[1].split(', ').map(Number)
    expect(transform).toBeDefined()
    expect(Math.atan2(transform![1], transform![0])).toBeCloseTo(Math.PI / 4)
    const svg = await diagramSvg(image)
    const milestone = await page.evaluate(svg => {
      const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
      const mark = root.querySelector('rect.milestone')!
      const [x, y, width, height] = ['x', 'y', 'width', 'height'].map(name => Number(mark.getAttribute(name)))
      return { attributes: root.querySelectorAll('[transform-origin]').length, center: [x + width / 2, y + height / 2] }
    }, svg)
    expect(milestone.attributes).toBe(0)
    expect(origin.split(' ').map(parseFloat)).toEqual(milestone.center)
  }
})

test('preserves authored Mermaid C4 and Venn paint and maps Sankey gradients to node colors', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const c4 = `C4Context
    Person(user,"User")
    System_Boundary(b,"Boundary") {
      System(sys,"System")
    }
    Rel(user,sys,"Uses","Link")
    UpdateElementStyle(user,$bgColor="#ececff",$fontColor="#333333",$borderColor="#9370db")
    UpdateElementStyle(b,$bgColor="#ffeecc",$borderColor="#555555")
    UpdateRelStyle(user,sys,$textColor="#333333",$lineColor="#444444")`
  const venn = `venn-beta
    set A: 10
    set B: 15
    union A,B: 5
    style A fill:#ececff,stroke:#9370db,color:#333333`
  const sankey = 'sankey-beta\nA,B,3\nB,C,1'
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  fixture.setRecentItems([agent([c4, venn, sankey].map(source => diagramFence('mermaid', source)).join('\n\n'))])
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/#/thread/alpha')
  const images = page.locator('[data-turn-id=recent] .diagram-block img')
  const c4Probes: PaintProbe[] = [
    ['.c4-person .label-container rect', 'fill'], ['.c4-person .label-container rect', 'stroke'],
    ['.c4-person .text-inner-tspan', 'fill'], ['rect[rx="2.5"]', 'fill'], ['rect[rx="2.5"]', 'stroke'],
    ['line[marker-end]', 'stroke'], ['line[marker-end] ~ text tspan', 'fill'],
  ]
  const vennProbes: PaintProbe[] = [
    ['[data-venn-sets="A"] path', 'fill'], ['[data-venn-sets="A"] path', 'stroke'], ['[data-venn-sets="A"] text', 'fill'],
    ['[data-venn-sets="B"] path', 'fill'],
  ]
  const lightVenn = await inspectDiagramPaint(images.nth(1), vennProbes)
  const lightC4 = await inspectDiagramPaint(images.nth(0), c4Probes)
  const sankeyProbes: PaintProbe[] = [
    ['.nodes .node rect', 'fill'], ['.links stop', 'stop-color'], ['.links .link', 'mix-blend-mode'],
  ]
  const lightSankey = await inspectDiagramPaint(images.nth(2), sankeyProbes)
  const lightUrls = await images.evaluateAll(nodes => nodes.map(node => node.getAttribute('src')))
  await page.emulateMedia({ colorScheme: 'dark' })
  for (const [index, url] of lightUrls.entries()) await expect(images.nth(index)).not.toHaveAttribute('src', url!)
  const darkC4 = await inspectDiagramPaint(images.nth(0), c4Probes)
  expect(lightC4.values.map(values => [...new Set(values)])).toEqual(
    ['#ECECFF', '#9370DB', '#333333', '#FFEECC', '#555555', '#444444', '#333333'].map(color => [cssRgb(color)]))
  expect(darkC4.values).toEqual(lightC4.values)
  const darkVenn = await inspectDiagramPaint(images.nth(1), vennProbes)
  expect(lightVenn.values.slice(0, 3)).toEqual(['#ECECFF', '#9370DB', '#333333'].map(color => [cssRgb(color)]))
  expect(darkVenn.values.slice(0, 3)).toEqual(lightVenn.values.slice(0, 3))
  expect(darkVenn.values[3]).not.toEqual(lightVenn.values[3])
  const darkSankey = await inspectDiagramPaint(images.nth(2), sankeyProbes)
  for (const [diagram, blend] of [[lightSankey, 'multiply'], [darkSankey, 'screen']] as const) {
    const [[a, b, c], stops, modes] = diagram.values
    expect(stops).toEqual([a, b, b, c])
    expect(modes).toEqual([blend, blend])
  }
})

const normalizedMermaidExamples = [
  {
    type: 'journey',
    source: `journey
      title My day
      section Morning
      Arrive: 5: Me, Bob
      Work: 1: Me
      section Afternoon
      Leave: 3: Me`,
  },
  {
    type: 'radar',
    source: `radar-beta
      title Radar
      axis a["One"], b["Two"], c["Three"]
      curve x["First"]{1,2,3}
      curve y["Second"]{3,2,1}
      showLegend true`,
  },
  { type: 'mindmap', source: 'mindmap\n  Root\n    Child\n      Leaf' },
  ...[false, true].map(vertical => ({
    type: vertical ? 'vertical timeline' : 'timeline',
    source: `timeline${vertical ? ' TD' : ''}
      title Timeline
      section First
        Today : Now : Also
      section Second
        Tomorrow : Next`,
  })),
]

for (const { type, source } of normalizedMermaidExamples) {
  test(`renders Mermaid ${type} with its normalized SVG in both OS schemes`, { tag: ['@markdown', '@history'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    await optInToMermaid(page)
    fixture.setRecentItems([agent(diagramFence('mermaid', source))])
    await page.emulateMedia({ colorScheme: 'light' })
    await page.goto('/#/thread/alpha')
    const image = page.locator('[data-turn-id=recent] .diagram-block img')
    for (const theme of ['light', 'dark'] as const) {
      if (theme === 'dark') {
        const lightUrl = await image.getAttribute('src')
        await page.emulateMedia({ colorScheme: theme })
        await expect(image).not.toHaveAttribute('src', lightUrl!)
      }
      const svg = await diagramSvg(image)
      if (type === 'journey') {
        expect(svg).not.toContain('overflow="visible"')
        expect(svg).not.toContain('<foreignObject')
        const journey = await inspectDiagramPaint(image, [
          ['text.journey-section tspan', 'fill'], ['text.task tspan', 'fill'],
          ['rect.journey-section', 'fill'], ['rect.task', 'fill'],
        ])
        const [headings, tasks, headingFills, taskFills] = journey.values
        expect(headings).toHaveLength(2)
        expect(tasks).toHaveLength(3)
        if (theme === 'light') expect([...headings, ...tasks]).toEqual(Array(5).fill(cssRgb('#333333')))
        headings.forEach((color, index) => assertColorContrast(color, headingFills[index]))
        tasks.forEach((color, index) => assertColorContrast(color, taskFills[index]))
      } else if (type === 'radar') {
        expect(svg).not.toContain('overflow="visible"')
        const radar = await inspectDiagramPaint(image, [
          ['[class^="radarCurve-"]', 'fill'], ['[class^="radarLegendBox-"]', 'fill'],
          ['[class^="radarCurve-"]', 'stroke'], ['[class^="radarLegendBox-"]', 'stroke'],
          ['[class^="radarCurve-"]', 'fill-opacity'], ['[class^="radarLegendBox-"]', 'fill-opacity'],
        ])
        const [curves, keys, strokes, keyStrokes, opacity, keyOpacity] = radar.values
        expect(new Set(curves).size).toBe(2)
        expect(curves).toEqual(keys)
        expect(strokes).toEqual(keyStrokes)
        expect(opacity).toEqual(['0.5', '0.5'])
        expect(opacity).toEqual(keyOpacity)
      } else if (type === 'mindmap') {
        const { values } = await inspectDiagramPaint(image, [
          ['g.mindmap-node[id] > .node-bkg:not([id])', 'fill'], ['.mindmap-node .text-inner-tspan', 'fill'],
        ])
        expect(values[0]).toHaveLength(3)
        expect(values[1]).toHaveLength(3)
      } else {
        expect(svg).not.toContain('brightness(')
        const { values } = await inspectDiagramPaint(image, [
          ['.timeline-node .node-bkg', 'fill'], ['.eventWrapper .node-bkg', 'fill'],
          ['.lineWrapper line[stroke-dasharray]', 'stroke-dasharray'],
        ])
        expect(values[1]).toHaveLength(3)
        expect(values[1][0]).not.toBe(values[0][0])
        if (theme === 'light') {
          const brightened = values[0][0].match(/\d+/g)!.map(value => Math.min(255, Math.round(1.2 * Number(value))))
          expect(values[1][0]).toBe(`rgb(${brightened.join(', ')})`)
        }
        expect(values[2]).toEqual(Array(type === 'timeline' ? 2 : 3).fill('5px, 5px'))
        const references = [...svg.matchAll(/marker-end="url\(#([^)]*)\)"/g)].map(match => match[1])
        expect(new Set(references)).toEqual(new Set([type === 'timeline' ? 'mermaid-diagram-arrowhead' : 'undefined-arrowhead']))
        expect(svg).toContain(`<marker id="${references[0]}"`)
      }
    }
  })
}

test('renders closed Codex diagram fences as they stream and copies the original source', {
  tag: ['@markdown', '@history', '@connection', '@persistence'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  await page.addInitScript(() => {
    const copied: string[] = []
    Reflect.set(window, 'diagramCopies', copied)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { copied.push(text) } } })
  })
  const loads: string[] = []
  page.on('request', request => { if (mermaidRenderer.test(request.url())) loads.push(request.url()) })
  fixture.setRecentItems([
    { id: 'reasoning', type: 'reasoning', summary: [diagramFence('mermaid', flowchart)], content: [] },
  ])
  await page.goto('/#/thread/alpha')
  await expect(page.locator('[data-turn-id=recent] code')).toHaveCount(1)
  expect(loads).toEqual([])
  const live = { threadId: 'alpha', turnId: 'diagrams', itemId: 'response' }
  const delta = (text: string) => fixture.notify('item/agentMessage/delta', { ...live, delta: text })
  const answer = page.locator('[data-turn-id=diagrams] [data-type=agentMessage]')
  const opening = diagramFence('mermaid', flowchart).slice(0, -3)
  delta(opening + '`')
  await expect(answer.locator('code')).toContainText('開始')
  await expect(answer.locator('img')).toHaveCount(0)
  expect(loads).toEqual([])
  delta('``')
  const flow = answer.locator('.diagram-preview img').first()
  await expect(flow).toBeVisible()
  expect(await diagramSvg(flow)).toContain('開始')
  const frame = page.locator('iframe.mermaid-renderer-frame')
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
  expect(await page.evaluate(() => document.querySelector<HTMLIFrameElement>('.mermaid-renderer-frame')?.contentDocument === null)).toBe(true)
  await answer.getByRole('button', { name: 'Copy code (mermaid)' }).click()
  await answer.getByRole('button', { name: 'Source', exact: true }).click()
  await expect(flow).toHaveCount(0)
  await expect(answer.locator('code')).toBeVisible()

  const extra = '\n\n' + diagramFence('mermaid', sequence).split('\n').map(line => '> ' + line).join('\n')
    + '\n\n' + diagramFence('svg', svgDiagram).split('\n').map((line, i) => (i ? '  ' : '- ') + line).join('\n')
    + '\n\n' + diagramFence('js', 'let ordinary = true')
  delta(extra)
  const quoted = answer.locator('blockquote .diagram-block')
  await expect(quoted.locator('img')).toBeAttached()
  expect(await diagramSvg(quoted.locator('img'))).toContain('こんにちは')
  await expect(answer.locator('li .diagram-block img')).toBeAttached()
  await expect(answer.locator('code').last()).toHaveText('let ordinary = true')
  await expect(answer.getByRole('button', { name: 'Source', exact: true }).first()).toHaveAttribute('aria-pressed', 'true')
  const reply = diagramFence('mermaid', flowchart) + extra
  await answer.getByRole('button', { name: 'Copy response' }).click()
  expect(await page.evaluate(() => Reflect.get(window, 'diagramCopies'))).toEqual([flowchart + '\n', reply])
  expect(loads).toHaveLength(1)

  fixture.setRecentItems([agent(reply)])
  await page.reload()
  await expect(page.locator('[data-turn-id=recent] .diagram-block img').first()).toBeAttached()
  await expect(page.locator('[data-turn-id=recent] svg')).toHaveCount(0)
})

test('opts in to Mermaid rendering, cancels a pending load and persists the choice', {
  tag: ['@connection', '@history', '@markdown', '@persistence'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  const release = Promise.withResolvers<void>()
  let loads = 0
  await page.route(mermaidRenderer, async route => {
    if (++loads === 1) await release.promise
    await route.continue().catch(() => {})
  })
  fixture.setRecentItems([agent(`${diagramFence('mermaid', flowchart)}\n\n${diagramFence('svg', svgDiagram)}`)])
  await page.goto('/#/thread/alpha')
  const frame = page.locator('iframe.mermaid-renderer-frame')
  const answer = page.locator('[data-turn-id=recent]')
  const source = answer.getByLabel('mermaid code', { exact: true })
  const svg = answer.getByRole('img', { name: 'Colored shapes' })
  const image = answer.locator('.mermaid-preview img')
  await expect(svg).toBeVisible()
  await expect(source).toHaveText(flowchart)
  await expect(source).toBeVisible()
  await expect(frame).toHaveCount(0)
  expect(loads).toBe(0)
  const svgUrl = await svg.getAttribute('src')

  const toggle = page.getByRole('checkbox', { name: 'Render Mermaid diagrams in conversations' })
  const openSettings = async () => {
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    await expect(toggle).toBeVisible()
  }
  const closeSettings = page.getByRole('button', { name: 'Close settings', exact: true })
  await openSettings()
  try {
    await expect(toggle).not.toBeChecked()
    await toggle.check()
    await expect.poll(() => loads).toBe(1)
    await expect(frame).toBeAttached()
    await toggle.uncheck()
    await expect(frame).toHaveCount(0)
  } finally {
    release.resolve()
  }
  await expect(source).toBeVisible()
  await expect(image).toHaveCount(0)
  await toggle.check()
  await closeSettings.click()
  await expect(image).toBeVisible()
  expect(loads).toBe(2)
  await expect(svg).toHaveAttribute('src', svgUrl!)

  await page.reload()
  await expect(image).toBeVisible()
  const imageUrl = await image.getAttribute('src')
  await openSettings()
  await expect(toggle).toBeChecked()
  await toggle.uncheck()
  await closeSettings.click()
  await expect(frame).toHaveCount(0)
  await expect(source).toBeVisible()
  await expect(image).toHaveCount(0)
  expect(await page.evaluate(url => fetch(url!).then(() => true, () => false), imageUrl)).toBe(false)
  const completedLoads = loads
  await page.reload()
  await expect(svg).toBeVisible()
  await expect(source).toBeVisible()
  await expect(frame).toHaveCount(0)
  expect(loads).toBe(completedLoads)
})

test('falls back for malformed or unsafe diagrams without loading response resources', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  const rejectedMermaid = [
    'flowchart LR\n  A -->',
    '---\nconfig:\n  securityLevel: loose\n---\nflowchart LR\n  A --> B',
    'flowchart LR\n  ' + 'A --> B\n  '.repeat(301),
    'flowchart LR\n  %% ' + 'x'.repeat(32_768),
  ]
  const rejectedSvg = [
    '<svg><rect></svg>', '<svg width="9000" height="10"/>',
    '<svg>' + '<circle/>'.repeat(3000) + '</svg>',
    '<svg>' + 'x'.repeat(131_072) + '</svg>',
    '<svg><rect class="task" transform-origin="10px 10px"/></svg>',
    '<svg overflow="visible"><circle class="face" overflow="visible"/></svg>',
    '<svg><style>.eventWrapper{filter:brightness(120%);}</style></svg>',
    '<svg><g id="mermaid-diagram-node_0" class="mindmap-node"><path id="mermaid-diagram-node_0" class="node-bkg"/></g></svg>',
    '<svg><script/></svg>', '<svg onload="void(0)"/>', '<svg><foreignObject/></svg>',
    '<svg><image href="https://diagram-resource.invalid/image.svg"/></svg>',
    '<svg><use href="https://diagram-resource.invalid/external.svg#dot"/></svg>',
    '<svg><style>@import "https://diagram-resource.invalid/styles.css";</style></svg>',
    '<svg><rect fill="url(https://diagram-resource.invalid/paint.svg)"/></svg>',
    '<svg><use id="loop" href="#loop"/></svg>',
    '<svg><use href="#dot"><set attributeName="href" to="https://diagram-resource.invalid/file"/></use></svg>',
    '<svg><path><animate attributeName="style" to="display:none"/></path></svg>',
  ]
  const requests: string[] = []
  page.on('request', request => { if (request.url().includes('diagram-resource.invalid')) requests.push(request.url()) })
  const validSvg = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="4"/></svg>'
  fixture.setRecentItems([agent([...rejectedMermaid.map(code => diagramFence('mermaid', code)),
    ...[...rejectedSvg, validSvg].map(code => diagramFence('svg', code))].join('\n\n'))])
  await page.goto('/#/thread/alpha')
  const blocks = page.locator('[data-turn-id=recent] .diagram-block')
  await expect(blocks).toHaveCount(rejectedMermaid.length + rejectedSvg.length + 1)
  for (const block of await blocks.all()) await block.scrollIntoViewIfNeeded()
  const last = blocks.last().locator('img')
  await expect(last).toBeVisible()
  expect(await diagramSvg(last)).toContain('http://www.w3.org/2000/svg')
  await expect(blocks.locator('img')).toHaveCount(1)
  expect(await blocks.locator('pre:not([hidden]) code').allTextContents()).toEqual([...rejectedMermaid, ...rejectedSvg].map(code => code + '\n'))
  expect(requests).toEqual([])
})

test('keeps Mermaid source when the local renderer cannot load', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  fixture.setRecentItems([agent(diagramFence('mermaid', flowchart) + '\n\n' + diagramFence('svg', animatedDiagram))])
  await page.route(mermaidRenderer, route => route.abort())
  await page.goto('/#/thread/alpha')
  await expect(page.locator('.mermaid-renderer-frame')).toBeAttached()
  await expect(page.locator('.mermaid-renderer-frame')).toHaveCount(0, { timeout: 15_000 })
  const answer = page.locator('[data-turn-id=recent]')
  await expect(answer.locator('.diagram-block pre:not([hidden])')).toHaveText(flowchart)
  await expect(answer.locator('.diagram-block img')).toHaveCount(1)
})

for (const width of [1280, 320, 390]) {
  test(`shows and enlarges diagrams with keyboard controls at ${width}px`, {
    tag: ['@markdown', '@history', ...(width < 768 ? ['@mobile'] : [])],
  }, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 })
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
    const fixture = await installFixture(page)
    fixture.setRecentItems([agent(diagramFence('svg', svgDiagram) + '\n\n' + diagramFence('svg', animatedDiagram))])
    await page.goto('/#/thread/alpha')
    const blocks = page.locator('[data-turn-id=recent] .diagram-block')
    const staticImage = blocks.first().getByRole('img', { name: 'Colored shapes' })
    const original = await diagramSvg(staticImage)
    expect(original).toContain('#127dbc')
    expect(original).toContain('url(#tip)')
    expect(await staticImage.evaluate(node => node.getBoundingClientRect().width
      <= node.closest('.diagram-block')!.getBoundingClientRect().width)).toBe(true)
    const enlarge = blocks.first().getByRole('button', { name: 'Enlarge diagram' })
    await enlarge.focus()
    await page.keyboard.press('Enter')
    const modal = page.getByRole('dialog', { name: 'Enlarged diagram' })
    const close = modal.getByRole('button', { name: 'Close enlarged diagram' })
    await expect(close).toBeFocused()
    expect((await modal.boundingBox())?.width).toBe(width)
    expect((await modal.boundingBox())?.height).toBe(720)
    const region = modal.getByRole('region', { name: 'Diagram image' })
    expect(await region.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true)
    if (width < 768) expect(await region.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(modal).toHaveCount(0)
    await expect(enlarge).toBeFocused()
    await enlarge.click()
    await close.click()
    await expect(enlarge).toBeFocused()

    const animation = blocks.last()
    const image = animation.getByRole('img')
    const still = await diagramSvg(image)
    expect(still).not.toContain('<animate')
    expect(still).not.toContain('@keyframes')
    const beforePlayback = width === 390 ? await image.screenshot() : undefined
    await animation.getByRole('button', { name: 'Play animation' }).click()
    const playing = await diagramSvg(image)
    expect(playing).toContain('<animate attributeName="cx"')
    expect(playing).toContain('<animateTransform')
    expect(playing).toContain('<animateMotion')
    if (beforePlayback) await expect.poll(async () => (await image.screenshot()).equals(beforePlayback)).toBe(false)
    const url = await image.getAttribute('src')
    await animation.getByRole('button', { name: 'Source', exact: true }).click()
    await expect(animation.locator('pre')).toBeVisible()
    await expect(image).toHaveCount(0)
    expect(await page.evaluate(async url => fetch(url!).then(() => true, () => false), url)).toBe(false)
    await animation.getByRole('button', { name: 'Diagram', exact: true }).click()
    expect(await diagramSvg(image)).not.toContain('<animate')
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' })
    expect(await diagramSvg(staticImage)).toBe(original)
    expect(await diagramSvg(image)).toContain('<animate')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
  })
}

test('updates Mermaid for the theme and preserves source selection across history navigation', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  fixture.setRecentItems([agent(diagramFence('mermaid', flowchart))])
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/#/thread/alpha')
  const block = page.locator('[data-turn-id=recent] .diagram-block')
  const image = block.locator('img')
  const light = await diagramSvg(image)
  const lightUrl = await image.getAttribute('src')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(image).not.toHaveAttribute('src', lightUrl!)
  const dark = await diagramSvg(image)
  expect(dark).not.toBe(light)
  const source = block.getByRole('button', { name: 'Source', exact: true })
  await source.click()
  await page.getByRole('link', { name: /Beta/ }).click()
  await expect(page.locator('.mermaid-renderer-frame')).toHaveCount(0)
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(source).toHaveAttribute('aria-pressed', 'true')
  await block.getByRole('button', { name: 'Diagram', exact: true }).click()
  await expect(image).toBeVisible()
})

for (const transition of ['thread switch', 'disconnect', 'Standby', 'response replacement'] as const) {
  test(`retires pending diagrams on ${transition}`, { tag: ['@markdown', '@history', '@connection'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    await optInToMermaid(page)
    const release = Promise.withResolvers<void>()
    const requested = Promise.withResolvers<void>()
    let loads = 0
    await page.route(mermaidRenderer, async route => {
      if (++loads === 1) {
        requested.resolve()
        await release.promise
      }
      await route.continue().catch(() => {})
    })
    await page.goto('/#/thread/alpha')
    await expect(page.getByText('Recent history')).toBeVisible()
    const live = { threadId: 'alpha', turnId: 'pending-diagram', itemId: 'response' }
    fixture.notify('item/agentMessage/delta', { ...live, delta: diagramFence('mermaid', flowchart) })
    const item = page.locator('[data-turn-id=pending-diagram] [data-type=agentMessage]')
    await expect(item.locator('code')).toBeVisible()
    await requested.promise
    const frame = page.locator('iframe.mermaid-renderer-frame')
    await expect(frame).toBeAttached()
    const original = await item.locator('.diagram-block').elementHandle()
    try {
      if (transition === 'Standby') await enterStandbyFromSidebar(page)
      else if (transition === 'disconnect') await fixture.sockets.at(-1)!.close({ code: 1011 })
      else if (transition === 'thread switch') await page.getByRole('link', { name: /Beta/ }).click()
      else fixture.notify('item/completed', { ...live, item: agent('Authoritative replacement') })
      await expect(frame).toHaveCount(0)
    } finally {
      release.resolve()
    }
    expect(await original!.evaluate(node => node.querySelector('img'))).toBeNull()
    if (transition === 'Standby') {
      await page.locator('#resume').click()
      await expect(item.locator('img')).toBeVisible()
      expect(loads).toBe(2)
    }
    if (transition === 'response replacement') await expect(item).toContainText('Authoritative replacement')
  })
}

test('keeps the reading anchor when a delayed diagram changes response height', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  const release = Promise.withResolvers<void>()
  await page.route(mermaidRenderer, async route => {
    await release.promise
    await route.continue()
  })
  fixture.setRecentItems([agent(diagramFence('mermaid', flowchart)
    + '\n\n**Diagram reading anchor**\n\n' + 'Extra history line.\n\n'.repeat(85))])
  await page.goto('/#/thread/alpha')
  const anchor = page.getByText('Diagram reading anchor', { exact: true })
  await expect(anchor).toBeAttached()
  const top = await anchor.evaluate(node => {
    const scroll = node.closest('#scroll')!
    scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 8
    return node.getBoundingClientRect().top
  })
  release.resolve()
  await expect(page.locator('[data-turn-id=recent] .diagram-block img')).toBeAttached()
  expect(Math.abs(await anchor.evaluate(node => node.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(1)
})

test('previews a streamed Markdown fence at closure and retains its view and reading position', {
  tag: ['@markdown', '@history'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  const base = { threadId: 'alpha', turnId: 'markdown-fence', itemId: 'response' }
  const send = (delta: string) => fixture.notify('item/agentMessage/delta', { ...base, delta })
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Recent history')).toBeVisible()
  send('> ~~~MARKDOWN\n> # Streamed heading\n>\n> **Original**  \n> ~~')
  const answer = page.locator('[data-turn-id=markdown-fence] [data-type=agentMessage]')
  const block = answer.locator('blockquote .text-block').first()
  await expect(block.locator('code')).toHaveText('# Streamed heading\n\n**Original**  \n~~')
  await expect(block.getByRole('button', { name: 'Preview', exact: true })).toHaveCount(0)
  send('~')
  await expect(block.getByRole('heading', { name: 'Streamed heading' })).toBeVisible()
  const source = block.getByRole('button', { name: 'Source', exact: true })
  await source.click()
  await source.evaluate(node => node.dataset.retained = 'yes')
  send('\n>\n> More of the same quote.')
  await expect(answer.getByText('More of the same quote.')).toBeVisible()
  await expect(source).toHaveAttribute('data-retained', 'yes')
  await expect(source).toHaveAttribute('aria-pressed', 'true')
  await expect(source).toBeFocused()
  await expect(block.locator('code')).toHaveJSProperty('textContent', '# Streamed heading\n\n**Original**  \n')

  send('\n\n**A reading anchor**\n\n' + 'Later text.\n\n'.repeat(65))
  const anchor = answer.getByText('A reading anchor', { exact: true })
  await expect(answer.getByText('Later text.').last()).toBeAttached()
  const top = await anchor.evaluate(node => {
    const scroll = node.closest('#scroll')!
    scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 8
    return node.getBoundingClientRect().top
  })
  send('**Streaming tail**\n\n[ref]: https://example.org/late')
  await expect(answer.getByText('Streaming tail')).toBeAttached()
  await expect(source).toHaveAttribute('data-retained', 'yes')
  await expect(source).toHaveAttribute('aria-pressed', 'true')
  expect(Math.abs(await anchor.evaluate(node => node.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(1)
})

for (const width of [320, 390, 1280]) {
  test(`opens, copies and closes saved Markdown previews at ${width}px`, {
    tag: ['@markdown', '@history', ...(width < 768 ? ['@mobile'] : [])],
  }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    const fixture = await installFixture(page)
    await page.addInitScript(() => {
      const copies: string[] = []
      Reflect.set(window, 'previewCopies', copies)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { copies.push(text) } } })
    })
    const input = '# Saved preview\n\n**Original**  \n\n| A | B |\n| - | - |\n| One | Two |'
    const fence = diagramFence('mD', input)
    fixture.setRecentItems([agent(fence.split('\n').map((line, i) => (i ? '  ' : '- ') + line).join('\n'))])
    await page.goto('/#/thread/alpha')
    const block = page.locator('[data-type=agentMessage] li .markdown-preview-block')
    const title = block.getByRole('heading', { name: 'Saved preview' })
    const preview = block.getByRole('button', { name: 'Preview', exact: true })
    const source = block.getByRole('button', { name: 'Source', exact: true })
    const expand = block.getByRole('button', { name: 'Expand Markdown preview' })
    const copy = block.getByRole('button', { name: 'Copy code (mD)' })
    const dialog = page.getByRole('dialog', { name: 'Expanded Markdown preview' })
    await expect(title).toBeVisible()
    await title.evaluate(node => node.dataset.retained = 'yes')
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await expect(preview).toHaveAttribute('aria-pressed', 'true')
      const dimensions = await block.evaluate(node => {
        const { left, right } = node.getBoundingClientRect()
        const controls = Array.from(node.querySelectorAll('button'), button => button.getBoundingClientRect())
        return controls.every(box => box.width > 0 && box.height > 0 && box.left >= left && box.right <= right)
          && getComputedStyle(node.querySelector('.preview-controls')!).flexWrap === 'wrap'
          && document.documentElement.scrollWidth === innerWidth
      })
      expect(dimensions).toBe(true)
      await preview.focus()
      await page.keyboard.press('Tab')
      await expect(source).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(expand).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(dialog).toBeVisible()
      await expect(dialog.getByRole('heading', { name: 'Saved preview' })).toHaveAttribute('data-retained', 'yes')
      await expect(dialog.getByRole('cell')).toHaveText(['One', 'Two'])
      const close = dialog.getByRole('button', { name: 'Close Markdown preview' })
      await expect(close).toBeFocused()
      expect(await dialog.evaluate(node => [node.clientWidth, node.clientHeight])).toEqual([width, 760])
      await dialog.getByRole('button', { name: 'Copy code (mD)' }).click()
      if (colorScheme === 'light') await page.keyboard.press('Escape')
      else await close.press('Enter')
      await expect(dialog).toHaveCount(0)
      await expect(expand).toBeFocused()
      await expect(title).toHaveAttribute('data-retained', 'yes')
    }
    await source.press('Space')
    await expect(source).toHaveAttribute('aria-pressed', 'true')
    await expect(expand).toBeDisabled()
    await expect(title).toHaveCount(0)
    await copy.press('Enter')
    await preview.press('Enter')
    await copy.press('Enter')
    expect(await page.evaluate(() => Reflect.get(window, 'previewCopies'))).toEqual(Array(4).fill(input + '\n'))
    await source.click()
    await page.evaluate(() => { location.hash = '/thread/beta' })
    await expect(block).toHaveCount(0)
    await page.evaluate(() => { location.hash = '/thread/alpha' })
    await expect(source).toHaveAttribute('aria-pressed', 'true')
    await expect(block.locator('pre code')).toHaveJSProperty('textContent', input + '\n')
  })
}

test('uses standard rich Markdown inside previews and isolates inner failures and references', {
  tag: ['@markdown', '@history'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  await optInToMermaid(page)
  const remote = 'https://preview-resource.invalid'
  const requests: string[] = []
  await page.route(`${remote}/**`, route => {
    requests.push(route.request().url())
    return route.abort()
  })
  const literal = diagramFence('md', '# Literal inner Markdown')
  const content = [
    '## Rich preview', '', '> **Inner quote**', '', '1. One', '   - Two', '',
    '[Inner reference][shared] and [Dangerous](javascript&colon;example).', '',
    '[Outside definition][outside]', '', '[shared]: https://example.org/inner', '',
    `![Remote alt](${remote}/image.png) <img src="${remote}/raw.png" onerror="window.previewUnsafe=true">`, '',
    diagramFence('ts', 'const value = 1'), '', literal, '',
    'Valid formula $x^2$ and invalid formula $\\notACommand$.', '',
    'Space before the last diagrams.\n\n'.repeat(85),
    diagramFence('svg', svgDiagram), '', diagramFence('mermaid', flowchart), '',
    diagramFence('mermaid', 'invalid diagram syntax'),
  ].join('\n')
  const deep = '> '.repeat(4500) + 'Deep source'
  const ordinary = diagramFence('markdown', '# Stays source in unenhanced items')
  fixture.setRecentItems([
    { id: 'reasoning', type: 'reasoning', summary: [ordinary], content: [] },
    { id: 'command', type: 'commandExecution', command: 'fixture', status: 'completed', aggregatedOutput: ordinary },
    agent(['~~~~markdown\n' + content + '\n~~~~', '[Outer reference][shared]',
      '[shared]: https://example.org/outer\n[outside]: https://example.org/outside', diagramFence('md', deep),
      diagramFence('', '# Unspecified language')].join('\n\n')),
  ])
  await page.goto('/#/thread/alpha')
  const answer = page.locator('[data-type=agentMessage]')
  const block = answer.locator('.markdown-preview-block')
  await expect(answer.locator('pre code').filter({ hasText: 'Deep source' })).toBeVisible()
  await expect(page.locator('.markdown-preview-block')).toHaveCount(1)
  await expect(answer.locator('pre code').filter({ hasText: '# Unspecified language' })).toBeVisible()
  await expect(answer.getByRole('link', { name: 'Outer reference' })).toHaveAttribute('href', 'https://example.org/outer')
  await expect(block.getByRole('link', { name: 'Inner reference' })).toHaveAttribute('href', 'https://example.org/inner')
  await expect(block.getByRole('link')).toHaveCount(1)
  await expect(block.getByText('[Outside definition][outside]', { exact: true })).toBeVisible()
  await expect(block.locator('p').filter({ hasText: 'Remote alt' })).toBeVisible()
  await expect(block.locator('p').filter({ hasText: /<img src=.*onerror/ })).toBeVisible()
  await expect(block.locator('img:not(.diagram-preview img), [onerror]')).toHaveCount(0)
  await expect(block.locator('blockquote strong')).toHaveText('Inner quote')
  await expect(block.locator('ol ul li')).toHaveText('Two')
  await expect(block.locator('pre:not([hidden]) code').filter({ hasText: 'const value = 1' })).toBeVisible()
  await expect(block.locator('pre:not([hidden]) code').filter({ hasText: '# Literal inner Markdown' })).toBeVisible()
  await expect(block.locator('.math-rendered')).toHaveCount(1)
  await expect(block.locator('.markdown-math:not(.math-rendered)')).toHaveText('$\\notACommand$')
  expect(requests).toEqual([])
  expect(await page.evaluate(() => Reflect.get(window, 'previewUnsafe'))).toBeUndefined()

  await block.getByRole('button', { name: 'Expand Markdown preview' }).click()
  const dialog = page.getByRole('dialog', { name: 'Expanded Markdown preview' })
  const diagrams = dialog.locator('.diagram-block')
  const scroll = dialog.getByRole('region', { name: 'Markdown document' })
  await scroll.evaluate(node => { node.scrollTop = node.scrollHeight })
  await expect(diagrams.nth(0).locator('img')).toBeVisible()
  await expect(diagrams.nth(1).locator('img')).toBeVisible()
  await expect(diagrams.nth(2).locator('pre')).toHaveText('invalid diagram syntax')
  await expect(diagrams.nth(2).getByRole('button', { name: 'Diagram', exact: true })).toHaveCount(0)
  const enlarge = diagrams.nth(1).getByRole('button', { name: 'Enlarge diagram' })
  await enlarge.click()
  await expect(page.getByRole('dialog', { name: 'Enlarged diagram' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(enlarge).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(block.locator('.diagram-preview img')).toHaveCount(2)
})

test('reads Markdown preview files only on click and retires an expanded read on disconnect', {
  tag: ['@markdown', '@workspace', '@history', '@connection'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  fixture.setRecentItems([agent(diagramFence('md', '[Source line](example.txt:2) and [Local image](./pixel.png).'))])
  const reads = () => fixture.frames.filter(frame => frame.method === 'command/exec'
    && (frame.params?.command as string[])[4]?.startsWith('/workspace/alpha/'))
    .map(frame => (frame.params?.command as string[]).slice(4, 6))
  await page.goto('/#/thread/alpha')
  const block = page.locator('.markdown-preview-block')
  const expand = block.getByRole('button', { name: 'Expand Markdown preview' })
  await expand.click()
  const dialog = page.getByRole('dialog', { name: 'Expanded Markdown preview' })
  expect(reads()).toEqual([])
  await dialog.getByRole('button', { name: 'Source line' }).click()
  await expect(dialog.locator('mark[data-line="2"]')).toHaveText('<img src="x">')
  await page.keyboard.press('Escape')
  await expect(block.locator('mark')).toBeVisible()
  await expect(expand).toBeFocused()
  await expand.click()
  fixture.commands.holdDownload('pixel.png')
  await dialog.getByRole('button', { name: 'Local image' }).click()
  await expect(dialog.getByText('Loading file…')).toBeVisible()
  expect(reads()).toEqual([['/workspace/alpha/example.txt', 'range'], ['/workspace/alpha/pixel.png', 'complete']])
  await fixture.sockets.at(-1)!.close({ code: 1011 })
  await expect(dialog).toHaveCount(0)
  fixture.commands.release()
  await expect(block.getByRole('button', { name: 'Local image' })).toHaveAttribute('aria-expanded', 'false')
  await expect(block.locator('img')).toHaveCount(0)
})

for (const transition of ['thread switch', 'Standby'] as const) {
  test(`retires Markdown preview rendering on ${transition}`, { tag: ['@markdown', '@history', '@connection'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    await optInToMermaid(page)
    const release = Promise.withResolvers<void>()
    let loads = 0
    await page.route(mermaidRenderer, async route => {
      if (++loads === 1) await release.promise
      await route.continue().catch(() => {})
    })
    fixture.setRecentItems([agent('~~~~md\n' + diagramFence('mermaid', flowchart) + '\n~~~~')])
    await page.goto('/#/thread/alpha')
    const block = page.locator('.markdown-preview-block')
    const frame = page.locator('iframe.mermaid-renderer-frame')
    await expect(frame).toBeAttached()
    await block.getByRole('button', { name: 'Expand Markdown preview' }).click()
    const dialog = page.getByRole('dialog', { name: 'Expanded Markdown preview' })
    await expect(dialog.locator('.diagram-block pre')).toBeVisible()
    try {
      if (transition === 'thread switch') await page.evaluate(() => { location.hash = '/thread/beta' })
      else {
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
        await enterStandbyFromSidebar(page)
      }
      await expect(dialog).toHaveCount(0)
      await expect(frame).toHaveCount(0)
    } finally {
      release.resolve()
    }
    if (transition === 'Standby') {
      await page.locator('#resume').click()
      await expect(block.locator('img')).toBeVisible()
      expect(loads).toBe(2)
    } else await expect(block).toHaveCount(0)
  })
}

test('streams incomplete Markdown, reuses stable blocks and copies fenced code', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.addInitScript(() => {
    const copied: string[] = []
    Reflect.set(window, 'copiedMarkdown', copied)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { copied.push(text) } } })
  })
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const base = { threadId: 'alpha', turnId: 'markdown', itemId: 'response' }
  const sendDelta = (delta: string) => fixture.notify('item/agentMessage/delta', { ...base, delta })
  sendDelta('# Stable heading\n\n**bold *nested')
  const body = page.locator('[data-type=agentMessage] .markdown').last()
  const heading = body.getByRole('heading', { name: 'Stable heading' })
  await expect(heading).toBeVisible()
  await heading.evaluate(node => node.dataset.retained = 'yes')
  await expect(body).toContainText('**bold *nested')
  sendDelta('***\n\n[Link](https://example.org')
  await expect(body.locator('strong em')).toHaveText('nested')
  await expect(body).toContainText('[Link](https://example.org')
  await expect(body.getByRole('link', { name: 'Link', exact: true })).toHaveCount(0)
  sendDelta(')\n\n| A | B |\n| --')
  await expect(body.getByRole('link', { name: 'Link' })).toBeVisible()
  await expect(body.getByRole('table')).toHaveCount(0)
  sendDelta(' | -- |\n| left | right |\n\n' + '```ts\n  const greeting')
  await expect(body.getByRole('table')).toBeVisible()
  const ts = body.getByRole('button', { name: 'Copy code (ts)' })
  await expect(ts).toBeVisible()
  await ts.evaluate(node => node.dataset.retained = 'yes')
  sendDelta(' = "<b>";  \n```\n\n~~~\n\tsecond\n~~~')
  await expect(body.getByRole('button', { name: 'Copy code', exact: true })).toBeVisible()
  await expect(body.locator('.text-block-label')).toHaveText(['ts', 'Code'])
  await expect(ts).toHaveAttribute('data-retained', 'yes')
  await expect(heading).toHaveAttribute('data-retained', 'yes')

  fixture.notify('item/completed', { ...base, item: agent([
    '# Stable heading', '', 'Authoritative **reply**.', '',
    '```ts', '  const greeting = "<b>";  ', '```', '',
    '~~~', '\tsecond', '~~~',
  ].join('\n')) })
  await expect(body.locator('strong')).toHaveText('reply')
  sendDelta('late duplicate')
  await expect(body).not.toContainText(/nested|late duplicate|right/)
  await expect(heading).toHaveAttribute('data-retained', 'yes')
  await ts.click()
  await body.getByRole('button', { name: 'Copy code', exact: true }).click()
  await expect(body.getByRole('status')).toHaveText(['Copied', 'Copied'])
  expect(await page.evaluate(() => Reflect.get(window, 'copiedMarkdown'))).toEqual([
    '  const greeting = "<b>";  \n', '\tsecond\n',
  ])
})

test('copies each Codex response as Markdown while streaming, after completion and from saved history', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.addInitScript(() => {
    const writes: string[] = []
    Reflect.set(window, 'responseCopies', writes)
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (text: string) => { writes.push(text) },
    } })
  })
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Recent history')).toBeVisible()
  const base = { threadId: 'alpha', turnId: 'response-copy' }
  const receive = (itemId: string, delta: string) => fixture.notify('item/agentMessage/delta', { ...base, itemId, delta })
  const complete = (item: object) => fixture.notify('item/completed', { ...base, item })
  const responses = (turnId: string) => page.locator(`[data-turn-id="${turnId}"] > .turn-items > [data-type=agentMessage]`)
  const copies = () => page.evaluate(() => Reflect.get(window, 'responseCopies'))

  async function copyResponse(response: Locator) {
    const heading = response.locator(':scope > h4')
    await expect(heading).toHaveText('Codex')
    await expect(heading).toHaveCSS('position', 'static')
    await expect(response.getByRole('button', { name: 'Copy response', exact: true })).toHaveCount(1)
    const bar = response.locator(':scope > .markdown + .message-footer')
    const button = bar.getByRole('button', { name: 'Copy response', exact: true })
    await expect(button).toHaveAttribute('title', 'Copy response')
    await button.click()
    await expect(bar.getByRole('status')).toHaveText('Copied')
  }

  const live = responses(base.turnId)
  const first = live.first()
  const initial = 'First **draft**\r\n\r\n> A quote with a [guide](https://example.org/guide)\r\n'
  receive('first', initial)
  await expect(first.getByRole('link', { name: 'guide' })).toBeVisible()
  await copyResponse(first)
  expect(await copies()).toEqual([initial])

  const code = '\ttext with trailing spaces  '
  const partial = initial + '\r\n```txt\r\n' + code + '\r\n'
  receive('first', partial.slice(initial.length))
  await expect(first.getByRole('button', { name: 'Copy code (txt)' })).toBeVisible()
  await copyResponse(first)
  expect(await copies()).toEqual([initial, partial])

  const firstFinal = { ...agent(partial.replace('**draft**', '**final**') + '```\r\n'), id: 'first', phase: 'commentary' }
  complete(firstFinal)
  await expect(first.locator('strong')).toHaveText('final')
  const operations = [
    { id: 'reasoning', type: 'reasoning', summary: ['**Operation summary**'], content: [] },
    { id: 'search', type: 'webSearch', query: 'Operation query' },
  ]
  for (const item of operations) complete(item)
  const second = live.nth(1)
  const secondDraft = '> **Second draft**\n> Another line\n\nSee [details](https://example.org/details).\n'
  receive('second', secondDraft)
  await expect(second.getByRole('link', { name: 'details' })).toBeVisible()
  await expect(page.locator('[data-turn-id=response-copy] .operation-group > summary')).toHaveText('2 operations')
  await copyResponse(second)
  await copyResponse(first)
  expect(await copies()).toEqual([initial, partial, secondDraft, firstFinal.text])

  const secondFinal = { ...agent(secondDraft.replace('Second draft', 'Second answer')), id: 'second', phase: 'final_answer' }
  complete(secondFinal)
  fixture.notify('turn/completed', { ...base, turn: turn(base.turnId, 'completed') })
  await expect(second.locator('strong')).toHaveText('Second answer')
  await copyResponse(second)
  await first.getByRole('button', { name: 'Copy quote' }).click()
  await first.getByRole('button', { name: 'Copy code (txt)' }).click()
  expect(await copies()).toEqual([
    initial, partial, secondDraft, firstFinal.text, secondFinal.text,
    'A quote with a [guide](https://example.org/guide)', code + '\n',
  ])

  fixture.setRecentItems([firstFinal, ...operations, secondFinal])
  await page.reload()
  const saved = responses('recent')
  await expect(saved).toHaveCount(2)
  await expect(page.locator('[data-turn-id=recent] .operation-group > summary')).toHaveText('2 operations')
  await copyResponse(saved.nth(1))
  await copyResponse(saved.first())
  expect(await copies()).toEqual([secondFinal.text, firstFinal.text])
})

for (const [locale, normalTime] of [
  ['ja-JP', '2026年12月1日 14:23:07'],
  ['en-US', /December 1, 2026.*2:23:07\sPM/],
] as const) {
  test.describe(`Item timestamps in ${locale}`, () => {
    test.use({ locale, timezoneId: 'Asia/Tokyo', viewport: { width: 320, height: 780 } })

    test('shows dates through seconds and toggles precise details without overflow', { tag: ['@history', '@mobile'] }, async ({ page }) => {
      const fixture = await installFixture(page)
      const iso = '2026-12-01T05:23:07.492Z'
      const ms = Date.parse(iso)
      fixture.setRecentItems([
        { id: 'prompt', type: 'userMessage', startedAtMs: ms, content: [{ type: 'text', text: 'Prompt' }] },
        { ...agent('Response'), startedAtMs: ms - 1, completedAtMs: ms },
        { id: 'plan', type: 'plan', text: 'Plan', completedAtMs: ms },
        { id: 'search', type: 'webSearch', query: 'Search', completedAtMs: ms },
      ])
      await page.goto('/#/thread/alpha')
      const scroll = page.locator('#scroll')
      for (const type of ['userMessage', 'agentMessage', 'plan', 'webSearch']) {
        const button = scroll.locator(`[data-type=${type}] .message-time`)
        const time = button.locator('time')
        await expect(button).toHaveAttribute('aria-pressed', 'false')
        await expect(time).toHaveText(normalTime)
        await expect(time).toHaveAttribute('datetime', iso)
        expect(await scroll.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
        expect(await button.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)

        await button.click()
        await expect(button).toHaveAttribute('aria-pressed', 'true')
        await expect(time).toHaveText(/\.492.*(?:GMT\+9|JST)/)
        await expect(time).toHaveAttribute('datetime', iso)
        expect(await scroll.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
        expect(await button.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)

        await button.press('Enter')
        await expect(button).toHaveAttribute('aria-pressed', 'false')
        await expect(time).toHaveText(normalTime)
      }
    })
  })
}

test('copies Markdown from individual inputs, nested quotes, code and current plans', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (value: string) => { Reflect.set(window, 'lastMarkdownCopy', value) },
    } })
  })
  const code = '  <b>literal</b>  '
  const quoted = ['> **Outer** [guide](https://example.org)', '> > *Inner*', '>', '> ```txt', `> ${code}`, '> ```'].join('\n')
  const path = '/work/files/0123456789abcdef0123456789abcdef-note.txt'
  const first = `# First input\n\n${quoted}\n\nUploaded server file (path reference): "${path}"`
  const second = 'Second **input** with `inline code` [bad](javascript:alert) <img src=x onerror="window.unsafe=true">'
  fixture.setRecentItems([{ id: 'prompt', type: 'userMessage', startedAtMs: 1795916535492, content: [
    { type: 'text', text: first },
    { type: 'localImage', path: '/work/screenshot.png' },
    { type: 'text', text: second },
  ] }])
  await page.goto('/#/thread/alpha')
  const user = page.locator('.user-content')
  const inputs = user.locator(':scope > *')
  await expect(inputs).toHaveCount(3)
  await expect(inputs.nth(0).getByRole('heading', { name: 'First input' })).toBeVisible()
  await expect(inputs.nth(0).getByRole('button', { name: /Inspect uploaded file/ })).toBeVisible()
  await expect(inputs.nth(1)).toHaveText(/screenshot.png/)
  await expect(inputs.nth(2).locator('strong')).toHaveText('input')
  await expect(inputs.nth(2).locator('code')).toHaveCSS('color', 'rgb(13, 13, 13)')
  await expect(inputs.nth(2).locator('a, img, [onerror]')).toHaveCount(0)
  await expect(inputs.nth(2)).toContainText('<img src=x onerror="window.unsafe=true">')
  await expect(user.locator('blockquote blockquote em')).toHaveText('Inner')
  await expect(user.getByRole('link', { name: 'guide' })).toBeVisible()

  async function copy(button: Locator, expected: string) {
    await button.click()
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'lastMarkdownCopy'))).toBe(expected)
  }
  const footer = page.locator('.user-content + .message-footer')
  const copyInput = (number: number) => footer.getByRole('button', { name: `Copy message text ${number}`, exact: true })
  await expect(footer.locator('time')).toHaveCount(1)
  await expect(footer.getByRole('button')).toHaveText(['', '', /.+/])
  await expect(copyInput(1)).toHaveAttribute('title', 'Copy message text 1')
  await expect(copyInput(2)).toHaveAttribute('title', 'Copy message text 2')
  await copy(copyInput(1), first)
  await copy(copyInput(2), second)
  const outer = user.locator('.user-text > div > .quote-block')
  const inner = outer.locator('blockquote .quote-block')
  const copyQuote = (quote: Locator) => quote.locator(':scope > .text-block-heading').getByRole('button', { name: 'Copy quote' })
  await copy(copyQuote(outer), ['**Outer** [guide](https://example.org)', '> *Inner*', '', '```txt', code, '```'].join('\n'))
  await copy(copyQuote(inner), '*Inner*')
  await copy(user.getByRole('button', { name: 'Copy code (txt)' }), code + '\n')

  const base = { threadId: 'alpha', turnId: 'markdown-plans' }
  const reasoning = page.locator('[data-type=reasoning] details')
  const summaryDelta = (delta: string) => fixture.notify('item/reasoning/summaryTextDelta', {
    ...base, itemId: 'summary', summaryIndex: 0, delta,
  })
  summaryDelta('**Reasoning**')
  await expect(reasoning).not.toHaveAttribute('open')
  await reasoning.locator('summary').click()
  summaryDelta('\n\n> *Live quote*')
  await expect(reasoning.locator('blockquote em')).toHaveText('Live quote')
  await expect(reasoning).toHaveAttribute('open')
  await copy(reasoning.getByRole('button', { name: 'Copy quote' }), '*Live quote*')
  await reasoning.locator('summary').click()
  summaryDelta('\n> still streaming')
  await expect(reasoning.locator('blockquote')).toContainText('still streaming')
  await expect(reasoning).not.toHaveAttribute('open')

  const proposal = page.locator('[data-type=plan]')
  const proposedDelta = (delta: string) => fixture.notify('item/plan/delta', { ...base, itemId: 'proposal', delta })
  proposedDelta('## Proposed\n\n- **First**')
  await expect(proposal.getByRole('heading', { name: 'Proposed', exact: true })).toBeVisible()
  await copy(proposal.getByRole('button', { name: 'Copy proposed plan' }), '## Proposed\n\n- **First**')
  proposedDelta('\n- [Second](https://example.org)')
  await expect(proposal.getByRole('link', { name: 'Second' })).toBeVisible()
  await copy(proposal.getByRole('button', { name: 'Copy proposed plan' }),
    '## Proposed\n\n- **First**\n- [Second](https://example.org)')

  const plan = page.locator('.execution-plan')
  const explanation = '**Work ahead**\n\n[Unsafe](javascript:alert) <script>window.unsafe=true</script>'
  const step = 'Review *change*\n\n```diff\n-old\n+new\n```'
  fixture.notify('turn/plan/updated', { ...base, explanation, plan: [
    { step, status: 'inProgress' }, { step: '**Verify**', status: 'pending' },
  ] })
  await expect(plan.locator('strong')).toHaveText(['Work ahead', 'Verify'])
  await expect(plan.locator('a, script')).toHaveCount(0)
  await expect(plan.locator('.plan-status')).toHaveText(['In progress', 'Pending'])
  await copy(plan.getByRole('button', { name: 'Copy code (diff)' }), '-old\n+new\n')
  await copy(plan.getByRole('button', { name: 'Copy execution plan' }),
    explanation + '\n\n1. [In progress] Review *change*\n\n   ```diff\n   -old\n   +new\n   ```\n2. [Pending] **Verify**')
  const block = plan.locator('pre')
  await block.evaluate(node => node.dataset.retained = 'yes')
  fixture.notify('turn/plan/updated', { ...base, explanation: null, plan: [
    { step, status: 'completed' }, { step: '> **Verified**', status: 'inProgress' },
  ] })
  await expect(plan.locator('.plan-status')).toHaveText(['Completed', 'In progress'])
  await expect(block).toHaveAttribute('data-retained', 'yes')
  await copy(plan.getByRole('button', { name: 'Copy quote' }), '**Verified**')
  await copy(plan.getByRole('button', { name: 'Copy execution plan' }),
    '1. [Completed] Review *change*\n\n   ```diff\n   -old\n   +new\n   ```\n2. [In progress]\n\n   > **Verified**')
  expect(await page.evaluate(() => Reflect.get(window, 'unsafe'))).toBeUndefined()
  await page.reload()
  await copy(copyInput(2), second)
  await copy(copyInput(1), first)
})

for (const width of [1440, 360]) {
  test(`places Markdown copy actions in their headers and native copy actions below their content at ${width}px`, { tag: ['@markdown', '@history', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const fixture = await installFixture(page)
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async (value: string) => {
          if (document.documentElement.hasAttribute('data-deny-copy')) throw new Error('Clipboard denied')
          document.documentElement.dataset.copy = value
        },
      } })
      Object.defineProperty(document, 'execCommand', { value: () => false })
    })
    const code = 'long-code-'.repeat(160)
    const language = 'long-language-'.repeat(30)
    const quote = ['**Outer**', '> *Inner*', '', `\`\`\`${language}`, code, '```'].join('\n')
    const response = ['Answer', '', '> foobar', '', ...quote.split('\n').map(line => `> ${line}`), '', 'End of answer'].join('\n')
    fixture.setRecentItems([
      { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: '**User text**' }] },
      agent(response),
    ])
    await page.goto('/#/thread/alpha')
    const user = page.locator('[data-type=userMessage]')
    await expect(user.locator('.user-content + .message-footer').getByRole('button', { name: 'Copy message text' })).toBeVisible()

    const answer = page.locator('[data-type=agentMessage]')
    const quotes = answer.locator('.markdown > div > .quote-block')
    const simple = quotes.first()
    const outer = quotes.nth(1)
    const inner = outer.locator('blockquote .quote-block')
    const header = (block: Locator) => block.locator(':scope > .text-block-heading')
    const copyQuote = (quote: Locator) => header(quote).getByRole('button', { name: 'Copy quote' })
    const copyAnswer = answer.getByRole('button', { name: 'Copy response' })
    const codeHeader = header(answer.locator('.text-block'))
    const copyCode = codeHeader.getByRole('button', { name: `Copy code (${language})` })
    const pre = answer.getByLabel(`${language} code`, { exact: true })

    async function expectHeaderRow(heading: Locator, label: Locator, button: Locator, content: string) {
      await expect(label).toBeVisible()
      await expect(button).toBeVisible()
      const geometry = await heading.evaluate((node, content) => {
        const label = node.firstElementChild!.getBoundingClientRect()
        const button = node.querySelector('button')!.getBoundingClientRect()
        const heading = node.getBoundingClientRect()
        const style = getComputedStyle(node)
        return {
          adjacent: node.nextElementSibling?.matches(content),
          verticalOffset: (label.top + label.bottom - button.top - button.bottom) / 2,
          leftOffset: label.left - heading.left - node.clientLeft - parseFloat(style.paddingLeft),
          rightOffset: button.right - heading.left - node.clientLeft - node.clientWidth + parseFloat(style.paddingRight),
          gap: button.left - label.right,
          contentOffset: node.nextElementSibling!.getBoundingClientRect().top - button.bottom,
        }
      }, content)
      expect(geometry.adjacent).toBe(true)
      expect(Math.abs(geometry.verticalOffset)).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.leftOffset)).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.rightOffset)).toBeLessThanOrEqual(1)
      expect(geometry.gap).toBeGreaterThan(0)
      expect(geometry.contentOffset).toBeGreaterThanOrEqual(0)
    }

    const codeLabel = codeHeader.locator('.text-block-label')
    await expect(codeLabel).toHaveText(language)
    await expect(codeLabel).toHaveCSS('text-overflow', 'ellipsis')
    expect(await codeLabel.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    await expectHeaderRow(codeHeader, codeLabel, copyCode, 'pre')
    await expect(simple.locator('blockquote')).toHaveText('foobar')
    for (const quoteBlock of [simple, outer, inner]) {
      const heading = header(quoteBlock)
      const icon = heading.locator('.icon-quote')
      await expect(heading).toHaveText('')
      await expect(icon).toHaveAttribute('title', 'Quote')
      await expectTablerIcon(heading, 'quote')
      await expectHeaderRow(heading, icon, copyQuote(quoteBlock), 'blockquote')
    }
    await expect(answer.locator(':scope > .markdown + .message-footer').getByRole('button', { name: 'Copy response' })).toBeVisible()
    const scrollLeft = await pre.evaluate(node => {
      node.scrollLeft = node.scrollWidth
      return node.scrollLeft
    })
    expect(scrollLeft).toBeGreaterThan(0)
    await copyCode.click()
    await expect(page.locator('html')).toHaveAttribute('data-copy', code + '\n')
    expect(await pre.evaluate(node => node.scrollLeft)).toBe(scrollLeft)
    for (const [button, payload] of [
      [copyQuote(simple), 'foobar'], [copyQuote(inner), '*Inner*'], [copyQuote(outer), quote], [copyAnswer, response],
    ] as const) {
      await button.click()
      await expect(page.locator('html')).toHaveAttribute('data-copy', payload)
    }
    await page.locator('html').evaluate(node => node.setAttribute('data-deny-copy', ''))
    await copyCode.click()
    const feedback = codeHeader.getByRole('status')
    await expect(feedback).toHaveText('Could not copy. Select the text to copy manually.')
    await expect(feedback).toBeVisible()
    await expectHeaderRow(codeHeader, codeLabel, copyCode, 'pre')
    expect(await pre.evaluate(node => node.scrollLeft)).toBe(scrollLeft)

    const base = { threadId: 'alpha', turnId: 'copy-layout' }
    fixture.notify('turn/plan/updated', { ...base, explanation: 'Working plan', plan: [{ step: 'Check work', status: 'pending' }] })
    const plan = page.locator('.execution-plan')
    await expectCopyAfter(plan.locator('.plan-steps'), plan.getByRole('button', { name: 'Copy execution plan' }))
    fixture.notify('item/completed', { ...base, item: { id: 'plan', type: 'plan', text: 'Suggested steps' } })
    const proposal = page.locator('[data-type=plan]')
    await expect(proposal.locator(':scope > .markdown + .message-footer')
      .getByRole('button', { name: 'Copy proposed plan' })).toBeVisible()

    const items = [
      { id: 'command', type: 'commandExecution', command: 'fixture', aggregatedOutput: 'Command result' },
      { id: 'mcp', type: 'mcpToolCall', server: 'fixture', tool: 'lookup', result: { content: [{ type: 'text', text: 'MCP result' }] } },
      { id: 'change', type: 'fileChange', changes: [{ path: 'file.txt', kind: { type: 'add' }, diff: '+new' }] },
    ]
    for (const item of items) fixture.notify('item/completed', { ...base, item: { ...item, status: 'completed' } })
    await page.getByText('3 operations', { exact: true }).click()
    for (const [type, label, heading] of [
      ['commandExecution', 'Command output', 'command output'], ['mcpToolCall', 'MCP result', 'MCP result'], ['fileChange', 'Diff', 'diff'],
    ]) {
      const item = page.locator(`[data-type=${type}]`)
      await item.locator('summary').click()
      await expect(item.locator('.text-block-heading + pre')).toHaveAttribute('aria-label', label)
      await expect(item.locator('.text-block-heading')).toHaveText(heading)
      await expectCopyAfter(item.getByLabel(label, { exact: true }), item.getByRole('button', { name: `Copy ${heading}` }))
    }
  })

  test(`places panel copy actions at the bottom right at ${width}px`, { tag: ['@approvals-subagents', '@connection', '@history', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const fixture = await installFixture(page)
    fixture.enableWorkspaceCommands()
    await page.goto('/#/thread/alpha')

    await page.getByRole('button', { name: 'Conversation actions' }).click()
    await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
    await expectCopyAfter(page.locator('#thread-action-buttons'), page.getByRole('button', { name: 'Copy thread link' }))
    await page.keyboard.press('Escape')

    await page.getByLabel('Attachments', { exact: true }).click()
    await page.getByRole('button', { name: 'Workspace files' }).click()
    const workspace = page.getByRole('dialog', { name: 'Workspace files' })
    await workspace.getByRole('button', { name: 'File · example.txt' }).click()
    const pathButtons = [
      workspace.getByRole('button', { name: 'Copy absolute path' }),
      workspace.getByRole('button', { name: 'Copy workspace-relative path' }),
    ]
    await workspace.getByRole('button', { name: 'Preview text' }).click()
    const pathRows = await expectCopyAfter(workspace.getByText('/workspace/alpha/example.txt', { exact: true }), ...pathButtons)
    const previewRows = await expectCopyAfter(workspace.getByLabel('File contents', { exact: true }),
      workspace.getByRole('button', { name: 'Copy visible preview' }),
      workspace.getByRole('button', { name: 'Copy complete file' }))
    for (const [first, second] of [pathRows, previewRows]) {
      if (width === 360) expect(second).toBeGreaterThan(first)
      else expect(second).toBeCloseTo(first)
    }
    await workspace.getByRole('button', { name: 'Close', exact: true }).click()

    if (width === 360) await page.getByRole('button', { name: 'Threads', exact: true }).click()
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    const diagnostics = page.locator('#connection-diagnostics')
    await diagnostics.locator('summary').click()
    await expectCopyAfter(diagnostics.getByText('Includes server processing time.'),
      diagnostics.getByRole('button', { name: 'Copy diagnostics' }))
  })
}

test('groups consecutive mixed operations while preserving disclosures and the reading position', { tag: '@history' }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRecentItems([agent('Earlier history\n\n' + 'History line\n'.repeat(120))])
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Earlier history', { exact: true })).toBeVisible()
  const scroll = page.locator('#scroll')
  await scroll.evaluate(node => { node.scrollTop = 120 })
  const base = { threadId: 'alpha', turnId: 'mixed' }
  const add = (id: string, type: string, fields = {}) =>
    fixture.notify('item/completed', { ...base, item: { id, type, ...fields } })
  const mixed = page.locator('[data-turn-id=mixed] > .turn-items')
  const groups = mixed.locator(':scope > .operation-group')
  add('command', 'commandExecution', { command: 'echo mixed', status: 'completed', aggregatedOutput: 'mixed output' })
  const command = mixed.locator('[data-type=commandExecution] details')
  await expect(command).toBeAttached()
  await expect(groups).toHaveCount(0)
  add('patch', 'fileChange', { status: 'completed', changes: [] })
  const group = groups.first()
  const heading = group.locator(':scope > summary')
  await expect(heading).toHaveText('2 operations')
  await expect(group).not.toHaveAttribute('open')
  expect(await scroll.evaluate(node => node.scrollTop)).toBe(120)

  await heading.click()
  await command.locator('summary').click()
  await expect(command.getByLabel('Command output', { exact: true })).toBeVisible()
  add('search', 'webSearch', { query: 'Example query' })
  add('mcp', 'mcpToolCall', { server: 'fixture', tool: 'lookup', status: 'completed' })
  add('dynamic', 'dynamicToolCall', { tool: 'lookup', status: 'completed', contentItems: [{ type: 'inputText', text: '<b>Found</b>' }] })
  add('collab', 'collabAgentToolCall', { tool: 'spawnAgent', status: 'completed' })
  add('output', 'functionCallOutput', { name: 'fixture-function', output: 'Function result' })
  add('subagent', 'subAgentActivity', { kind: 'interacted', agentPath: '/root/worker' })
  add('image', 'imageView', { path: '/work/view.png' })
  add('generation', 'imageGeneration', { status: 'completed', savedPath: '/work/generated.png' })
  add('wait', 'sleep', { durationMs: 250 })
  await expect(heading).toHaveText('11 operations')
  const operationTypes = (locator: Locator) =>
    locator.locator('article').evaluateAll(nodes => nodes.map(node => node.dataset.type))
  expect(await operationTypes(group)).toEqual([
    'commandExecution', 'fileChange', 'webSearch', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
    'functionCallOutput', 'subAgentActivity', 'imageView', 'imageGeneration', 'sleep',
  ])
  await expect(group).toHaveAttribute('open')
  await expect(command).toHaveAttribute('open')
  await expect(group.locator('.operation-metadata')).toHaveText([
    'Example query', 'lookup completed <b>Found</b>', 'spawnAgent completed', 'fixture-function Function result',
    'interacted /root/worker', '/work/view.png', 'completed /work/generated.png', 'Duration 250 ms',
  ])
  await expect(group.locator('.operation-metadata').first()).toBeVisible()
  await expect(group.locator('.operation-metadata b')).toHaveCount(0)
  await heading.click()
  add('another-wait', 'sleep')
  await expect(heading).toHaveText('12 operations')
  await expect(group).not.toHaveAttribute('open')
  await expect(command).toHaveAttribute('open')
  add('speech', 'agentMessage', { text: 'Between operations' })
  add('search-again', 'webSearch')
  add('wait-again', 'sleep')
  add('reason', 'reasoning', { summary: ['Reasoning between tools'], content: [] })
  add('view', 'imageView', { path: '/work/grouped.png' })
  add('proposal', 'plan', { text: 'Plan break' })
  add('after-plan', 'sleep')
  await expect(mixed.locator(':scope > article, :scope > details > summary')).toHaveText([
    '12 operations', /Between operations/, '4 operations', /Plan break/, 'sleep',
  ])
  expect(await operationTypes(groups.nth(1))).toEqual(['webSearch', 'sleep', 'reasoning', 'imageView'])
  await expect(mixed.getByText('/work/grouped.png', { exact: true })).toBeHidden()
  fixture.notify('item/completed', { threadId: 'alpha', turnId: 'next', item: { id: 'new-wait', type: 'sleep' } })
  const next = page.locator('[data-turn-id=next] > .turn-items')
  await expect(next.locator(':scope > article[data-type=sleep]')).toBeVisible()
  await expect(next.locator('.operation-group')).toHaveCount(0)

  await heading.click()
  await expect(command.getByLabel('Command output', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Load older turns' }).click()
  await expect(page.getByText('Older history', { exact: true })).toBeAttached()
  await expect(group).toHaveAttribute('open')
  await expect(command).toHaveAttribute('open')
  await expect(groups.nth(1)).not.toHaveAttribute('open')
})

test('counts visible reasoning summaries in live and saved operation groups', { tag: ['@history', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Recent history')).toBeVisible()
  const base = { threadId: 'alpha', turnId: 'reasoning-tools' }
  const add = (item: object) => fixture.notify('item/completed', { ...base, item })
  const command = { id: 'command', type: 'commandExecution', command: 'echo mixed', status: 'completed' }
  const search = { id: 'search', type: 'webSearch', query: 'Example query' }
  const summaryItem = (id: string, summary: string[]) => ({ id, type: 'reasoning', summary, content: [] })
  const receivePart = (itemId: string) =>
    fixture.notify('item/reasoning/summaryPartAdded', { ...base, itemId, summaryIndex: 0 })
  const receiveText = (itemId: string, delta: string) =>
    fixture.notify('item/reasoning/summaryTextDelta', { ...base, itemId, summaryIndex: 0, delta })
  const groups = page.locator('[data-turn-id=reasoning-tools] > .turn-items > .operation-group')
  const group = groups.first()
  const heading = group.locator(':scope > summary')
  const summaries = (locator: Locator) => locator.locator('article[data-type=reasoning] > details')
  const orderedTypes = (locator: Locator) => locator.locator(':scope > .turn-items > article')
    .evaluateAll(nodes => nodes.map(node => node.dataset.type))
  const unavailable = (locator: Locator) => locator.getByText('Reasoning summary unavailable.').filter({ visible: true })
  const mixedTypes = ['commandExecution', 'reasoning', 'webSearch']

  add(command)
  receivePart('summary')
  receivePart('empty')
  add(search)
  await expect(heading).toHaveText('2 operations')
  expect(await orderedTypes(group)).toEqual(['commandExecution', 'webSearch'])
  await heading.click()
  receiveText('summary', '**Read**')
  await expect(heading).toHaveText('3 operations')
  expect(await orderedTypes(group)).toEqual(mixedTypes)
  await expect(group).toHaveAttribute('open')
  const summary = summaries(group).first()
  const disclosure = summary.locator('summary')
  await expect(disclosure).toHaveText('Reasoning summary')
  await expect(summary).not.toHaveAttribute('open')
  await disclosure.click()
  await expect(summary.locator('strong')).toBeVisible()
  receiveText('summary', '\n\n> *Verified*')
  await expect(summary.locator('blockquote em')).toHaveText('Verified')
  await expect(summary.locator('blockquote em')).toBeVisible()

  await heading.click()
  add(summaryItem('empty', []))
  await expect(heading).toHaveText('4 operations')
  const completedTypes = ['commandExecution', 'reasoning', 'reasoning', 'webSearch']
  expect(await orderedTypes(group)).toEqual(completedTypes)
  await expect(group).not.toHaveAttribute('open')
  await expect(summary).toHaveAttribute('open')
  await heading.click()
  await expect(unavailable(group)).toBeVisible()
  await disclosure.click()
  await expect(summary.locator('blockquote')).toBeHidden()
  receiveText('summary', ' again')
  await expect(summary.locator('blockquote')).toHaveText('Verified again')
  await expect(summary.locator('blockquote')).toBeHidden()

  const plan = { id: 'plan', type: 'plan', text: 'Plan boundary' }
  add(plan)
  receiveText('standalone', '**Still open**')
  const standalone = page.locator('[data-turn-id=reasoning-tools] > .turn-items > article[data-type=reasoning] > details')
  await standalone.locator('summary').click()
  await expect(standalone.locator('strong')).toBeVisible()
  const followingSearch = { ...search, id: 'following-search' }
  add(followingSearch)
  const followingGroup = groups.nth(1)
  await expect(followingGroup.locator(':scope > summary')).toHaveText('2 operations')
  await expect(followingGroup).toHaveAttribute('open')
  await expect(summaries(followingGroup).locator('strong')).toBeVisible()
  expect(await orderedTypes(followingGroup)).toEqual(['reasoning', 'webSearch'])

  fixture.setRecentItems([
    command, summaryItem('summary', ['**Read**\n\n> *Verified* again']), summaryItem('empty', []), search,
    plan, summaryItem('standalone', ['**Still open**']), followingSearch,
  ])
  await page.reload()
  const saved = page.locator('[data-turn-id=recent] > .turn-items > .operation-group')
  await expect(saved.locator(':scope > summary')).toHaveText(['4 operations', '2 operations'])
  await expect(saved.and(page.locator('[open]'))).toHaveCount(0)
  expect(await orderedTypes(saved.first())).toEqual(completedTypes)
  expect(await orderedTypes(saved.nth(1))).toEqual(['reasoning', 'webSearch'])
  await saved.first().locator(':scope > summary').click()
  await expect(unavailable(saved.first())).toBeVisible()
  await expect(summaries(saved.first()).first().locator('blockquote')).toBeHidden()
  await summaries(saved.first()).first().locator('summary').click()
  await expect(saved.first().locator('blockquote em')).toBeVisible()
})

test('resolves references from later deltas and keeps pending content scoped to its thread', { tag: ['@history', '@threads'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const base = { threadId: 'alpha', turnId: 'reference', itemId: 'response' }
  const source = 'See [streaming reference][guide].\n\nA separate paragraph.'
  fixture.notify('item/agentMessage/delta', { ...base, delta: source })
  await expect(page.getByText('See [streaming reference][guide].')).toBeVisible()
  fixture.notify('item/agentMessage/delta', { ...base, delta: '\n\n[guide]: https://example.org/guide' })
  await expect(page.getByRole('link', { name: 'streaming reference' })).toHaveAttribute('href', 'https://example.org/guide')
  fixture.notify('item/completed', { ...base, item: agent(source) })
  await expect(page.getByRole('link', { name: 'streaming reference' })).toHaveCount(0)
  await expect(page.getByText('See [streaming reference][guide].')).toBeVisible()

  fixture.notify('item/agentMessage/delta', {
    ...base, turnId: 'next', delta: '**Alpha only**',
  })
  await page.getByRole('link', { name: /Beta/ }).click()
  await expect(page.locator('#title')).toHaveText('Beta')
  await expect(page.locator('#timeline')).not.toContainText(/Alpha only|streaming reference/)
})

test('configures native execution, restores per-thread settings, and isolates server catalogs', { tag: ['@providers', '@composer', '@connection', '@persistence', '@protocol'] }, async ({ page }) => {
  const local = await installFixture(page)
  local.setModes(modes.map(mode => mode.mode === 'plan'
    ? { ...mode, model: otherModel.model, reasoning_effort: 'high' } : mode))
  const remoteEndpoint = 'wss://composer.example.test/codex/ws'
  await installFixture(page, remoteEndpoint, true)
  await page.goto('/')
  await page.locator('#threads [data-thread-id=alpha]').click()

  const settings = page.getByRole('button', { name: 'Execution settings', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Execution settings' })
  const modelSelector = dialog.getByLabel('Model', { exact: true })
  const effort = dialog.getByLabel('Reasoning effort', { exact: true })
  const mode = dialog.getByLabel('Collaboration mode', { exact: true })
  const speed = dialog.getByLabel('Speed', { exact: true })
  const done = dialog.getByRole('button', { name: 'Done' })
  const draft = page.getByRole('textbox', { name: 'Message' })

  await page.getByLabel('Attachments', { exact: true }).click()
  await settings.click()
  await expect(modelSelector.locator('option')).toHaveText([
    'Automatic (Quick fixture)', 'Quick fixture (server default)', 'Detailed fixture',
  ])
  await expect(dialog.getByText('Description of Quick fixture')).toBeVisible()
  await modelSelector.selectOption(otherModel.id)
  await expect(effort.locator('option')).toHaveText(['Automatic', 'Model default (high)', 'high'])
  await expect(speed).toBeHidden()
  await modelSelector.selectOption(fastModel.id)
  await effort.selectOption({ label: 'none' })
  await expect(dialog.getByText('No extra reasoning')).toBeVisible()
  await mode.selectOption('plan')
  await expect(modelSelector).toBeEnabled()
  await expect(modelSelector).toHaveValue(fastModel.id)
  await expect(effort.locator('option:checked')).toHaveText('none')
  await speed.selectOption('priority')
  await expect(dialog.getByText('Fixture Fast tier')).toBeVisible()
  await done.click()
  await draft.fill('Keep this draft')
  expect(local.frames.some(frame => frame.method === 'turn/start')).toBe(false)

  await page.locator('#threads [data-thread-id=beta]').click()
  await page.getByLabel('Attachments', { exact: true }).click()
  await settings.click()
  await expect(modelSelector).toHaveValue('')
  await modelSelector.selectOption(otherModel.id)
  await effort.selectOption({ label: 'high' })
  await done.click()
  await page.locator('#threads [data-thread-id=alpha]').click()
  await expect(draft).toHaveValue('Keep this draft')
  await page.reload()
  await expect(draft).toHaveValue('Keep this draft')
  await page.getByLabel('Attachments', { exact: true }).click()
  await settings.click()
  await expect(modelSelector).toHaveValue(fastModel.id)
  await expect(effort.locator('option:checked')).toHaveText('none')
  await expect(mode).toHaveValue('plan')
  await expect(speed).toHaveValue('priority')
  await done.click()
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeVisible()
  expect(local.frames.findLast(frame => frame.method === 'turn/start')?.params).toEqual({
    threadId: 'alpha',
    input: [{ type: 'text', text: 'Keep this draft', text_elements: [] }],
    collaborationMode: {
      mode: 'plan', settings: { model: fastModel.model, reasoning_effort: 'none', developer_instructions: null },
    },
    serviceTierForTurn: 'priority',
  })
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.getByLabel('Conversation history')).toContainText('Streamed <b>text</b>')

  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await page.getByLabel('WebSocket URL').fill(remoteEndpoint)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await page.getByRole('link', { name: /^(?:Unread )?Remote Alpha$/ }).click()
  await page.getByLabel('Attachments', { exact: true }).click()
  await settings.click()
  await expect(modelSelector.locator('option')).toHaveText([
    'Automatic (Remote fixture)', 'Remote fixture (server default)',
  ])
  await expect(modelSelector).toHaveValue('')
  await expect(mode).toBeDisabled()
  await expect(dialog.getByText('Plan Mode is unavailable for this conversation.')).toBeVisible()
  await expect(speed).toBeHidden()
})

test('keeps model and effort across mode switches and saves changes made in Plan', { tag: ['@providers', '@composer', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setModels([
    fastModel, {
      ...otherModel,
      supportedReasoningEfforts: [
        ...otherModel.supportedReasoningEfforts, { reasoningEffort: 'low', description: 'Less reasoning' },
      ],
    },
  ])
  fixture.setModes([
    { name: 'Plan work', mode: 'plan', model: otherModel.model, reasoning_effort: 'high' },
    { name: 'Default work', mode: 'default', model: fastModel.model, reasoning_effort: 'medium' },
  ])
  await page.goto('/#/thread/alpha')

  const tools = page.getByLabel('Attachments', { exact: true })
  const plan = page.getByRole('button', { name: 'Plan mode', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Execution settings' })
  const modelSelector = dialog.getByLabel('Model', { exact: true })
  const effortSelector = dialog.getByLabel('Reasoning effort', { exact: true })
  const done = dialog.getByRole('button', { name: 'Done' })
  const modelPicker = page.locator('#pick-model')
  const effortPicker = page.locator('#pick-effort')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  const starts = () => fixture.frames.filter(frame => frame.method === 'turn/start')
  const expectCaptions = async (model: string, effort: string) => {
    await expect(modelPicker).toHaveAccessibleName(`Model: ${model}`)
    await expect(effortPicker).toHaveAccessibleName(`Reasoning effort: ${effort}`)
  }
  const togglePlan = async () => {
    await tools.click()
    await plan.click()
  }
  const sendWithSettings = async (mode: string, model: string, reasoning_effort: string) => {
    const count = starts().length
    await draft.fill(`Send in ${mode}`)
    await send.click()
    await expect.poll(() => starts()[count]?.params).toEqual({
      threadId: 'alpha',
      input: [{ type: 'text', text: `Send in ${mode}`, text_elements: [] }],
      collaborationMode: { mode, settings: { model, reasoning_effort, developer_instructions: null } },
    })
    await expect(draft).toHaveValue('')
  }

  await expectCaptions(fastModel.displayName, 'medium')
  await togglePlan()
  await expectCaptions(fastModel.displayName, 'medium')
  const mode = await openExecutionSettings(page)
  await expect(mode.locator('option:checked')).toHaveText('Plan work')
  await expect(modelSelector.locator('option:checked')).toHaveText('Automatic (Quick fixture)')
  await expect(effortSelector.locator('option:checked')).toHaveText('Automatic')
  await done.click()
  await sendWithSettings('plan', fastModel.model, 'medium')
  await stop.click()

  await modelPicker.click()
  await page.getByRole('group', { name: 'Model choices' }).getByRole('button', { name: otherModel.displayName }).click()
  await expectCaptions(otherModel.displayName, 'high')
  await effortPicker.click()
  await page.getByRole('group', { name: 'Reasoning effort choices' }).getByRole('button', { name: 'low', exact: true }).click()
  await expectCaptions(otherModel.displayName, 'low')

  await page.reload()
  await expectCaptions(otherModel.displayName, 'low')
  await openExecutionSettings(page)
  await expect(mode.locator('option:checked')).toHaveText('Plan work')
  await expect(modelSelector).toHaveValue(otherModel.id)
  await expect(effortSelector.locator('option:checked')).toHaveText('low')
  await done.click()
  await sendWithSettings('plan', otherModel.model, 'low')
  await stop.click()

  await togglePlan()
  await expectCaptions(otherModel.displayName, 'low')
  await openExecutionSettings(page)
  await expect(mode.locator('option:checked')).toHaveText('Default work')
  await done.click()
  await sendWithSettings('default', otherModel.model, 'low')
})

test('toggles Plan mode from the composer menu and sends the selected per-conversation mode', { tag: ['@providers', '@composer', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.deferAlpha()
  fixture.inheritPlan('beta')
  await page.goto('/')
  await page.locator('#threads [data-thread-id=alpha]').click()

  const tools = page.getByLabel('Attachments', { exact: true })
  const plan = page.getByRole('button', { name: 'Plan mode', exact: true })
  const planLabel = page.locator('#composer-plan-label')
  const settings = page.getByRole('button', { name: 'Execution settings', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Execution settings' })
  const mode = dialog.getByLabel('Collaboration mode')
  const done = dialog.getByRole('button', { name: 'Done' })
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const turnRequests = () => fixture.frames.filter(frame => frame.method === 'turn/start')

  await tools.click()
  await expect(plan).toBeDisabled()
  await expect.poll(() => fixture.frames.some(frame => frame.method === 'thread/resume')).toBe(true)
  fixture.releaseAlpha()
  await expect(plan).toBeEnabled()
  await expect(plan).toHaveAttribute('aria-pressed', 'false')
  await expect(planLabel).toBeHidden()
  await expect(plan.locator('+ button')).toHaveText('Thread goal…')
  await expect(page.locator('#composer-thread-goal + button')).toHaveText('Execution settings')
  await tools.click()
  await draft.fill('Draft for Alpha')
  await tools.click()
  await plan.click()
  await expect(plan).toBeHidden()
  await expect(planLabel).toBeVisible()
  await expect(planLabel).toHaveText('Plan')
  await expect(tools).toBeFocused()
  await expect(dialog).toBeHidden()
  await expect(draft).toHaveValue('Draft for Alpha')

  await tools.click()
  await expect(plan).toHaveAttribute('aria-pressed', 'true')
  await expect(plan.locator('.icon-check')).toBeVisible()
  await expect(plan.locator('.icon-check')).toHaveCSS('mask-image', iconPath('check'))
  await settings.click()
  await expect(mode).toHaveValue('plan')
  await mode.selectOption('')
  await done.click()
  await tools.click()
  await expect(plan).toHaveAttribute('aria-pressed', 'false')
  await expect(plan.locator('.icon-check[aria-hidden=true]')).toBeHidden()
  await expect(planLabel).toBeHidden()
  await plan.click()

  await page.locator('#threads [data-thread-id=beta]').click()
  await draft.fill('Draft for Beta')
  await tools.click()
  await expect(plan).toBeEnabled()
  await expect(plan).toHaveAttribute('aria-pressed', 'true')
  await expect(planLabel).toBeVisible()
  await settings.click()
  await expect(mode.locator('option:checked')).toHaveText('Automatic (Plan)')
  await done.click()
  await tools.click()
  await plan.click()
  await expect(tools).toBeFocused()
  await expect(planLabel).toBeHidden()
  await expect(draft).toHaveValue('Draft for Beta')
  await tools.click()
  await expect(plan).toHaveAttribute('aria-pressed', 'false')
  await settings.click()
  await expect(mode).toHaveValue('default')
  await done.click()
  expect(turnRequests()).toHaveLength(0)
  await send.click()
  await expect.poll(() => turnRequests().map(frame => frame.params)).toMatchObject([
    { threadId: 'beta', collaborationMode: { mode: 'default' } },
  ])

  await page.locator('#threads [data-thread-id=alpha]').click()
  await expect(draft).toHaveValue('Draft for Alpha')
  await tools.click()
  await expect(plan).toHaveAttribute('aria-pressed', 'true')
  await tools.click()
  await send.click()
  await expect.poll(() => turnRequests().at(1)?.params).toMatchObject({
    threadId: 'alpha', collaborationMode: { mode: 'plan' },
  })
  await tools.click()
  await expect(plan).toBeEnabled()
  await fixture.sockets.at(-1)!.close({ code: 1011 })
  await expect(page.locator('#status .connection-state-label')).toHaveText('Disconnected')
  await expect(plan).toBeDisabled()
  expect(turnRequests()).toHaveLength(2)
})

for (const colorScheme of ['light', 'dark'] as const) {
  test(`keeps all eight composer menu icons and labels keyboard reachable at 320px in ${colorScheme} mode`, { tag: ['@composer', '@mobile', '@workspace', '@providers', '@goals-skills'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    fixture.enableWorkspaceCommands()
    await page.setViewportSize({ width: 320, height: 640 })
    await page.emulateMedia({ colorScheme })
    await page.goto('/#/thread/alpha')
    await expect(page.locator('#draft')).toBeEnabled()
    const tools = page.getByLabel('Attachments', { exact: true })
    const menu = page.locator('.attachment-menu')
    const policies = menu.locator('#composer-policies')
    const plan = menu.getByRole('button', { name: 'Plan mode', exact: true })
    const check = plan.locator('.icon-check')
    await tools.press('Enter')
    await expect(policies).toHaveAccessibleName('Thread policies')
    await policies.press('Enter')
    const policyDialog = page.getByRole('dialog', { name: 'Thread policies' })
    await policyDialog.getByLabel('Approval policy for next turn').selectOption('on-request')
    await policyDialog.getByRole('button', { name: 'Done', exact: true }).press('Enter')
    await expect(tools).toBeFocused()
    await tools.press('Space')

    const items = [
      ['Workspace files', 'folder-open'], ['Attach images', 'photo'], ['Attach files', 'paperclip'],
      ['Add skills', 'puzzle'], ['Plan mode', 'list-check'], ['Thread goal…', 'target'],
      ['Execution settings', 'settings'], ['Thread policies · Changes for next turn', 'shield-check'],
    ]
    const labelStarts: number[] = []
    for (const [name, asset] of items) {
      const button = menu.getByRole('button', { name, exact: true })
      const icon = button.locator(':scope > .ui-icon').first()
      await expect(button).toHaveAccessibleName(name!)
      await expect(button).toBeEnabled()
      await expect(icon).toHaveAttribute('aria-hidden', 'true')
      await expect(icon).toHaveCSS('mask-image', iconPath(asset))
      await expect(icon).toHaveCSS('background-color', await button.evaluate(node => getComputedStyle(node).color))
      await page.keyboard.press('Tab')
      await expect(button).toBeFocused()
      const label = button.locator(':scope > span:not(.ui-icon)')
      const { x, width } = (await label.boundingBox())!
      labelStarts.push(x)
      expect(x + width).toBeLessThanOrEqual(320)
    }
    expect(Math.max(...labelStarts) - Math.min(...labelStarts)).toBeLessThan(1)
    expect(await policies.evaluate(button => {
      const label = button.querySelector('.ui-icon + span')!
      const indicator = label.querySelector('#pending-policy-indicator')!
      return [...indicator.getClientRects()].every(rect =>
        rect.right <= label.getBoundingClientRect().right + 1 &&
        rect.bottom <= button.getBoundingClientRect().bottom)
    })).toBe(true)
    await expect(plan).toHaveAttribute('aria-pressed', 'false')
    await expect(check).toBeHidden()
    await plan.press('Space')
    await expect(tools).toBeFocused()
    await tools.press('Enter')
    await expect(plan).toHaveAttribute('aria-pressed', 'true')
    await expect(plan.locator('.icon-list-check')).toBeVisible()
    await expect(check).toBeVisible()
    await expect(check).toHaveAttribute('aria-hidden', 'true')
    await expect(check).toHaveCSS('mask-image', iconPath('check'))
    expect((await check.boundingBox())!.x).toBeGreaterThan((await plan.getByText('Plan mode').boundingBox())!.x)
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(tools).toBeFocused()
    await page.goto('/#/new')
    await tools.press('Enter')
    await expect(menu.getByRole('button', { name: 'Add skills', exact: true })).toBeHidden()
    await expect(policies).toBeHidden()
  })
}

async function openExecutionSettings(page: Page) {
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Execution settings', exact: true }).click()
  return page.getByLabel('Collaboration mode', { exact: true })
}

for (const reload of [false, true]) {
  for (const selected of ['default', 'plan'] as const) {
    test(`synchronizes ${selected} across tabs ${reload ? 'after reload' : 'without reload'}`, { tag: ['@providers', '@composer', '@persistence'] }, async ({ page, context }) => {
      const first = await installFixture(page)
      const other = await context.newPage()
      const second = await installFixture(other)
      await page.goto('/#/thread/alpha')
      const mode = await openExecutionSettings(page)
      const initial = selected === 'plan' ? 'default' : 'plan'
      const done = page.getByRole('button', { name: 'Done' })
      await mode.selectOption(initial)
      await done.click()
      if (reload) await page.reload()

      const draft = page.getByRole('textbox', { name: 'Message' })
      const send = page.getByRole('button', { name: 'Send', exact: true })
      const plan = page.locator('#composer-plan-mode')
      await draft.fill('Keep my draft')
      await openExecutionSettings(page)
      await expect(mode).toHaveValue(initial)
      await other.goto('/#/thread/beta')
      const otherMode = await openExecutionSettings(other)
      await otherMode.selectOption(selected)
      await expect(mode).toHaveValue(initial)
      await other.goto('/#/thread/alpha')
      await openExecutionSettings(other)
      await otherMode.selectOption(selected)
      await expect(mode).toHaveValue(selected)
      await expect(plan).toHaveAttribute('aria-pressed', String(selected === 'plan'))
      await expect(plan.locator('.icon-check')).toHaveJSProperty('hidden', selected !== 'plan')
      expect(second.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
      await done.click()
      await expect(draft).toHaveValue('Keep my draft')
      await send.click()
      await expect.poll(() => first.frames.filter(frame => frame.method === 'turn/start').map(frame => frame.params))
        .toMatchObject([{ threadId: 'alpha', collaborationMode: { mode: selected }, input: [{ text: 'Keep my draft' }] }])
    })
  }
}

test('blocks Send when shared composer settings change before the storage event', { tag: ['@providers', '@composer', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  const mode = await openExecutionSettings(page)
  await mode.selectOption('plan')
  await page.getByRole('button', { name: 'Done' }).click()
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const plan = page.locator('#composer-plan-mode')
  const starts = () => fixture.frames.filter(frame => frame.method === 'turn/start')
  await draft.fill('Send after reviewing')
  // A same-document storage write changes the shared value without delivering a storage event to this tab.
  await page.evaluate(() => localStorage.setItem('codex-webui.v2.composer.alpha', JSON.stringify({ mode: 'default' })))
  await expect(plan).toHaveAttribute('aria-pressed', 'true')
  await send.click()
  await expect(page.locator('#error')).toContainText('Execution settings changed in another tab')
  await expect(plan).toHaveAttribute('aria-pressed', 'false')
  await expect(draft).toHaveValue('Send after reviewing')
  expect(starts()).toHaveLength(0)
  await send.click()
  await expect.poll(() => starts().map(frame => frame.params)).toMatchObject([
    { threadId: 'alpha', collaborationMode: { mode: 'default' }, input: [{ text: 'Send after reviewing' }] },
  ])
})

test('updates Automatic from server settings and preserves explicit Plan for the next turn', { tag: ['@providers', '@composer', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  const mode = await openExecutionSettings(page)
  const done = page.getByRole('button', { name: 'Done' })
  const plan = page.locator('#composer-plan-mode')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const starts = () => fixture.frames.filter(frame => frame.method === 'turn/start')
  const notifyMode = (threadId: string, mode: 'plan' | 'default') => fixture.notify('thread/settings/updated', {
    threadId, threadSettings: { model: fastModel.model, modelProvider: 'fixture-provider', collaborationMode: { mode } },
  })
  await expect(mode.locator('option:checked')).toHaveText('Automatic (Default)')
  notifyMode('alpha', 'plan')
  await expect(mode.locator('option:checked')).toHaveText('Automatic (Plan)')
  notifyMode('beta', 'default')
  await done.click()
  await expect(plan).toHaveAttribute('aria-pressed', 'true')
  await draft.fill('Inherit Plan')
  await send.click()
  await expect.poll(() => starts().length).toBe(1)
  expect(starts()[0]?.params).not.toHaveProperty('collaborationMode')
  await expect(draft).toHaveValue('')
  fixture.notify('turn/completed', { threadId: 'alpha', turn: turn('live', 'completed') })

  notifyMode('alpha', 'default')
  fixture.notify('turn/started', { threadId: 'alpha', turn: turn('default-turn', 'inProgress') })
  await openExecutionSettings(page)
  await mode.selectOption('plan')
  await done.click()
  await expect(page.locator('#thread-status')).toContainText('The Plan will be applied to the next turn')
  await openExecutionSettings(page)
  notifyMode('alpha', 'default')
  notifyMode('beta', 'plan')
  await expect(mode).toHaveValue('plan')
  await done.click()
  await expect(page.locator('#thread-status')).toContainText('The Plan will be applied to the next turn')
  fixture.notify('turn/completed', { threadId: 'alpha', turn: turn('default-turn', 'completed') })
  await draft.fill('Explicit Plan')
  await send.click()
  await expect.poll(() => starts().map(frame => frame.params)).toMatchObject([
    { threadId: 'alpha' }, { threadId: 'alpha', collaborationMode: { mode: 'plan' } },
  ])
})

for (const inherited of [false, true]) {
  test(`disables Plan mode when the target preset is ${inherited ? 'missing' : 'incompatible'}`, { tag: ['@providers', '@composer'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    if (inherited) fixture.inheritPlan('alpha')
    fixture.setModes(inherited ? modes.filter(mode => mode.mode === 'plan')
      : modes.map(mode => mode.mode === 'plan' ? { ...mode, model: 'unavailable-model' } : mode))
    await page.goto('/')
    await page.locator('#threads [data-thread-id=alpha]').click()
    await page.getByLabel('Attachments', { exact: true }).click()
    await page.getByRole('button', { name: 'Execution settings', exact: true }).click()
    const mode = page.getByRole('dialog').getByLabel('Collaboration mode')
    await expect(mode.locator('option')).toHaveText(inherited ? ['Automatic (Plan)', 'Plan']
      : ['Automatic (Default)', 'Default'])
    await page.getByRole('button', { name: 'Done' }).click()
    await page.getByLabel('Attachments', { exact: true }).click()
    const plan = page.getByRole('button', { name: 'Plan mode', exact: true })
    await expect(plan).toHaveAttribute('aria-pressed', String(inherited))
    await expect(plan).toBeDisabled()
  })
}

for (const { method, loading, failure } of [
  { method: 'model/list', loading: 'Loading model catalog', failure: 'Model catalog unavailable' },
  { method: 'collaborationMode/list', loading: 'Loading collaboration modes', failure: 'Collaboration modes could not be loaded' },
]) {
  test(`keeps saved Plan selected and blocks Send while ${method} is delayed or failed after reconnect`, { tag: ['@providers', '@composer', '@persistence', '@connection', '@protocol'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    const tools = page.getByLabel('Attachments', { exact: true })
    const plan = page.getByRole('button', { name: 'Plan mode', exact: true })
    const planLabel = page.locator('#composer-plan-label')
    const settings = page.getByRole('button', { name: 'Execution settings', exact: true })
    const done = page.getByRole('button', { name: 'Done', exact: true })
    const mode = page.getByLabel('Collaboration mode', { exact: true })
    const send = page.getByRole('button', { name: 'Send', exact: true })
    const draft = page.getByRole('textbox', { name: 'Message' })
    const feedback = page.locator('#thread-status')
    const starts = () => fixture.frames.filter(frame => frame.method === 'turn/start')
    await page.goto('/')
    await page.locator('#threads [data-thread-id=alpha]').click()
    await tools.click()
    await plan.click()
    await draft.fill('Plan after reconnect')

    fixture.deferDiscovery(method)
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expect(feedback).toContainText(`Plan selected. ${loading}`)
    await expect(send).toBeDisabled()
    await expect(planLabel).toBeVisible()
    await tools.click()
    await expect(plan).toHaveAttribute('aria-pressed', 'true')
    await settings.click()
    await expect(mode).toHaveValue('plan')
    await expect(page.locator('#composer-mode-info')).toContainText(loading)
    expect(starts()).toHaveLength(0)

    fixture.failDeferredDiscovery(method)
    await expect(page.locator('#composer-mode-info')).toContainText(failure)
    await expect(mode).toHaveValue('plan')
    await expect(send).toBeDisabled()
    await expect(planLabel).toBeVisible()
    expect(starts()).toHaveLength(0)
    if (method === 'model/list') {
      await page.getByRole('button', { name: 'Retry model catalog' }).click()
      await done.click()
    } else {
      await done.click()
      await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    }
    await expect(send).toBeEnabled()
    await expect(draft).toHaveValue('Plan after reconnect')
    expect(starts()).toHaveLength(0)
    await send.click()
    await expect.poll(() => starts().map(frame => frame.params)).toMatchObject([
      { collaborationMode: { mode: 'plan' } },
    ])
  })
}

for (const recovery of ['Refetch model catalog', 'Automatic']) {
  test(`recovers an incompatible saved Plan after reload via ${recovery}`, { tag: ['@providers', '@composer', '@persistence'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    const tools = page.getByLabel('Attachments', { exact: true })
    const draft = page.getByRole('textbox', { name: 'Message' })
    const send = page.getByRole('button', { name: 'Send', exact: true })
    await page.goto('/')
    await page.locator('#threads [data-thread-id=alpha]').click()
    await tools.click()
    await page.getByRole('button', { name: 'Plan mode', exact: true }).click()
    await draft.fill('Preserved across reload')
    fixture.setModels([otherModel])
    await page.reload()
    await expect(page.locator('#thread-status')).toContainText('No compatible model for Plan')
    await expect(send).toBeDisabled()
    await tools.click()
    await page.getByRole('button', { name: 'Execution settings', exact: true }).click()
    const mode = page.getByLabel('Collaboration mode', { exact: true })
    await expect(mode).toHaveValue('plan')
    if (recovery === 'Automatic') {
      // With no usable presets, the saved Plan must still be clearable.
      await expect(mode.locator('option')).toHaveCount(2)
      await mode.selectOption('')
    } else {
      fixture.setModels([fastModel])
      await page.getByRole('button', { name: recovery }).click()
    }
    await page.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(draft).toHaveValue('Preserved across reload')
    await expect(send).toBeEnabled()
    const starts = () => fixture.frames.filter(frame => frame.method === 'turn/start')
    expect(starts()).toHaveLength(0)
    await send.click()
    await expect.poll(() => starts().length).toBe(1)
    if (recovery === 'Automatic') expect(starts()[0]?.params).not.toHaveProperty('collaborationMode')
    else expect(starts()[0]?.params).toMatchObject({ collaborationMode: { mode: 'plan' } })
  })
}

for (const end of ['completion', 'Stop']) {
  test(`reserves Plan during a Default turn and sends the same draft and image after ${end}`, { tag: ['@providers', '@composer', '@workspace', '@protocol'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    const draft = page.getByRole('textbox', { name: 'Message' })
    const tools = page.getByLabel('Attachments', { exact: true })
    const send = page.getByRole('button', { name: 'Send', exact: true })
    const steer = page.getByRole('button', { name: 'Steer', exact: true })
    const starts = () => fixture.frames.filter(frame => frame.method === 'turn/start')
    const steers = () => fixture.frames.filter(frame => frame.method === 'turn/steer')
    await page.goto('/')
    await page.locator('#threads [data-thread-id=alpha]').click()
    fixture.notify('turn/started', { threadId: 'alpha', turn: turn('default-turn', 'inProgress') })
    await draft.fill('Plan the next turn')
    await page.locator('#attachment-input').setInputFiles({ name: 'plan.png', mimeType: 'image/png', buffer: png })
    await expect(steer).toBeEnabled()
    await tools.click()
    await page.getByRole('button', { name: 'Plan mode', exact: true }).click()
    await expect(page.getByText('The Plan will be applied to the next turn', { exact: true })).toBeVisible()
    await expect(steer).toBeDisabled()
    await steer.evaluate(button => (button as HTMLButtonElement).click())
    expect(steers()).toHaveLength(0)
    if (end === 'Stop') await page.getByRole('button', { name: 'Stop', exact: true }).click()
    else fixture.notify('turn/completed', { threadId: 'alpha', turn: turn('default-turn', 'completed') })
    await expect(send).toBeEnabled()
    await expect(draft).toHaveValue('Plan the next turn')
    await expect(page.getByRole('button', { name: 'Remove plan.png' })).toBeVisible()
    expect(starts()).toHaveLength(0)
    expect(steers()).toHaveLength(0)
    await send.click()
    await expect.poll(() => starts().map(frame => frame.params)).toMatchObject([{
      collaborationMode: { mode: 'plan' },
      input: [{ type: 'text', text: 'Plan the next turn' }, { type: 'image', url: imageUrl }],
    }])

    await expect(draft).toHaveValue('')
    await draft.fill('Additional input during Plan')
    await steer.click()
    await expect(draft).toHaveValue('')
    expect(steers().map(frame => frame.params)).toMatchObject([{
      expectedTurnId: 'live', input: [{ type: 'text', text: 'Additional input during Plan' }],
    }])
    expect(starts()).toHaveLength(1)
  })
}

test('retries a failed catalog while ordinary execution remains available', { tag: ['@providers', '@composer', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.failNextCatalog()
  await page.goto('/')
  await page.locator('#threads [data-thread-id=alpha]').click()
  const settings = page.getByRole('button', { name: 'Execution settings', exact: true })
  await page.getByLabel('Attachments', { exact: true }).click()
  await settings.click()
  await expect(page.getByText(/Model catalog unavailable/)).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await page.getByLabel('Attachments', { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Plan mode', exact: true })).toBeDisabled()
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('textbox', { name: 'Message' }).fill('Ordinary execution')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  await page.getByLabel('Attachments', { exact: true }).click()
  await settings.click()
  await page.getByRole('button', { name: 'Retry model catalog' }).click()
  await expect(page.getByLabel('Model', { exact: true }).locator('option')).toHaveCount(3)
})

test('steers the current turn and retains the draft after a late rejection', { tag: ['@composer', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.locator('#threads [data-thread-id=alpha]').click()
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const steer = page.getByRole('button', { name: 'Steer', exact: true })
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  await draft.fill('Start')
  await send.click()
  await expect(draft).toHaveValue('')
  await draft.fill('Focus on the browser')
  await steer.click()
  await expect(draft).toHaveValue('')
  expect(fixture.frames.findLast(frame => frame.method === 'turn/steer')?.params).toEqual({
    threadId: 'alpha', expectedTurnId: 'live',
    input: [{ type: 'text', text: 'Focus on the browser', text_elements: [] }],
  })

  fixture.deferSteering()
  await draft.fill('Late draft')
  await steer.click()
  await expect(steer).toBeDisabled()
  await expect(stop).toBeEnabled()
  await expect.poll(() => fixture.frames.filter(frame => frame.method === 'turn/steer').length).toBe(2)
  fixture.notify('turn/completed', { threadId: 'alpha', turn: turn('live', 'completed') })
  await expect(send).toBeDisabled()
  fixture.rejectSteering()
  await expect(page.locator('#thread-status')).toContainText('Send failed')
  await expect(draft).toHaveValue('')
  await page.getByRole('button', { name: 'Restore to draft' }).click()
  await expect(draft).toHaveValue('Late draft')
  await expect(send).toBeEnabled()
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
})

test('answers the open thread’s request while preserving other threads’ requests and approvals', { tag: ['@approvals-subagents', '@threads', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.locator('#threads [data-thread-id=alpha]').click()
  const sendRequest = (id: string, threadId: string) => fixture.request(id, 'item/tool/requestUserInput', {
    threadId, turnId: 'turn', itemId: 'questions', isBlocking: true, autoResolutionMs: null,
    questions: [
      { id: 'choice', header: 'Choice', question: 'Choose <b>one</b>', isOther: true, isSecret: false,
        options: [{ label: 'Yes', description: 'Continue' }] },
      { id: 'secret', header: 'Secret', question: 'Explain your choice', options: null, isOther: false, isSecret: true },
    ],
  })
  sendRequest('first', 'alpha')
  sendRequest('second', 'beta')
  fixture.request('approval', 'item/commandExecution/requestApproval', {
    threadId: 'alpha', turnId: 'turn', itemId: 'cmd', command: 'echo fixture',
  })
  const dialog = page.getByRole('dialog', { name: 'Pending questions' })
  await expect(dialog.getByText('Choose <b>one</b>')).toHaveCount(1)
  await expect(dialog.locator('b')).toHaveCount(0)
  const first = dialog.locator('form').filter({ has: page.getByRole('heading', { name: /Alpha/ }) })
  await first.getByLabel('Answer option').selectOption({ label: 'None of the above' })
  await first.getByRole('group', { name: 'Choice' }).getByLabel('Your answer').fill('Something else')
  const secret = first.getByRole('group', { name: 'Secret' }).getByLabel('Your answer')
  await expect(secret).toHaveAttribute('type', 'password')
  await secret.fill('An explanation')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await page.locator('#approval-dialog').getByRole('button', { name: 'Close' }).click()
  await page.getByRole('link', { name: 'Waiting for input Beta', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: /Beta/ })).toBeFocused()
  await expect(dialog.getByText('Choose <b>one</b>')).toHaveCount(1)
  await expect(dialog.locator('.user-input-request')).toHaveCount(1)
  fixture.notify('serverRequest/resolved', { threadId: 'beta', requestId: 'second' })
  await expect(dialog).toBeHidden()
  const approval = page.getByRole('region', { name: 'Pending approvals' })
  await expect(approval).toContainText('echo fixture')
  await approval.getByRole('button', { name: 'Decline' }).click()
  await expect.poll(() => fixture.responses.get('approval')).toEqual({ decision: 'decline' })

  await page.getByRole('link', { name: 'Waiting for input Alpha', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: /Alpha/ })).toBeFocused()
  await expect(secret).toHaveValue('An explanation')
  await first.getByRole('button', { name: 'Send answers' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Alpha', exact: true })).toBeFocused()
  await expect.poll(() => fixture.responses.get('first')).toEqual({
    answers: {
      choice: { answers: ['None of the above', 'user_note: Something else'] },
      secret: { answers: ['user_note: An explanation'] },
    },
  })
  expect(fixture.responses.has('second')).toBe(false)
})

test('keeps optional Plan answer details when changing options and correlates them by question ID', { tag: ['@approvals-subagents', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('Alpha')
  fixture.request('plan-details', 'item/tool/requestUserInput', {
    threadId: 'alpha', turnId: 'turn', itemId: 'questions', isBlocking: true, autoResolutionMs: null,
    questions: [
      { id: 'environment', header: 'Environment', question: 'Use a test environment?', isOther: true, isSecret: false,
        options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] },
      { id: 'credentials', header: 'Credentials', question: 'Use fixture credentials?', isOther: false, isSecret: true,
        options: [{ label: 'Yes', description: '' }] },
      { id: 'approval', header: 'Approval', question: 'Require approval?', isOther: false, isSecret: false,
        options: [{ label: 'Yes', description: '' }] },
    ],
  })
  const dialog = page.getByRole('dialog', { name: 'Pending questions' })
  const environment = dialog.getByRole('group', { name: 'Environment' })
  const credentials = dialog.getByRole('group', { name: 'Credentials' })
  const approval = dialog.getByRole('group', { name: 'Approval' })
  const send = dialog.getByRole('button', { name: 'Send answers' })
  const select = environment.getByLabel('Answer option')
  const supplement = environment.getByLabel('Additional details (optional)')
  await expect(supplement).toBeHidden()
  await select.selectOption({ label: 'Yes' })
  await expect(supplement).toBeVisible()
  await expect(supplement).not.toHaveAttribute('required')
  await supplement.fill(' Test environment only ')
  await select.selectOption({ label: 'None of the above' })
  const required = environment.getByLabel('Your answer')
  await expect(required).toHaveAttribute('required', '')
  await expect(required).toHaveValue(' Test environment only ')
  await required.fill('   ')
  await credentials.getByLabel('Answer option').selectOption({ label: 'Yes' })
  const secret = credentials.getByLabel('Additional details (optional)')
  await expect(secret).toHaveAttribute('type', 'password')
  await secret.fill(' Fixture credentials only ')
  await approval.getByLabel('Answer option').selectOption({ label: 'Yes' })
  await send.click()
  expect(fixture.responses.has('plan-details')).toBe(false)
  expect(await required.evaluate((field: HTMLInputElement) => field.validationMessage)).toBe('Enter an answer.')
  await select.selectOption({ label: 'No' })
  await expect(supplement).not.toHaveAttribute('required')
  await expect(supplement).toHaveValue('   ')
  await supplement.fill(' Test environment only ')
  await select.selectOption({ label: 'Yes' })
  await expect(supplement).toHaveValue(' Test environment only ')
  await send.click()
  await expect.poll(() => fixture.responses.get('plan-details')).toEqual({
    answers: {
      environment: { answers: ['Yes', 'user_note: Test environment only'] },
      credentials: { answers: ['Yes', 'user_note: Fixture credentials only'] },
      approval: { answers: ['Yes'] },
    },
  })
})

test('operates Plan mode and compact execution settings by keyboard at a narrow viewport', { tag: ['@providers', '@composer', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.locator('#threads [data-thread-id=alpha]').click()
  const settings = page.getByRole('button', { name: 'Execution settings', exact: true })
  const tools = page.getByLabel('Attachments', { exact: true })
  const plan = page.getByRole('button', { name: 'Plan mode', exact: true })
  const planLabel = page.locator('#composer-tools + #composer-plan-label')
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Mobile draft')
  await tools.press('Enter')
  await expect(plan).toBeEnabled()
  expect((await plan.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  for (const name of ['Workspace files', 'Attach images', 'Attach files', 'Add skills', 'Plan mode']) {
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name, exact: true })).toBeFocused()
  }
  await page.keyboard.press('Enter')
  await expect(plan).toBeHidden()
  await expect(planLabel).toHaveText('Plan')
  await expect(planLabel).toBeInViewport()
  await expect(send).toBeInViewport()
  await expect(tools).toBeFocused()
  await page.keyboard.press('Space')
  await expect(plan).toHaveAttribute('aria-pressed', 'true')
  await plan.click()
  await expect(plan).toBeHidden()
  await expect(planLabel).toBeHidden()
  await expect(tools).toBeFocused()
  await tools.press('Enter')
  await expect(plan).toHaveAttribute('aria-pressed', 'false')
  await settings.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Execution settings' })
  await expect(dialog.getByRole('heading')).toBeFocused()
  await page.keyboard.press('Tab')
  const model = dialog.getByLabel('Model', { exact: true })
  await expect(model).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(model).toHaveValue(fastModel.id)
  expect(await dialog.evaluate(node => node.scrollWidth)).toBeLessThanOrEqual(320)
  await model.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(tools).toBeFocused()
  await expect(draft).toBeInViewport()
  await expect(draft).toHaveValue('Mobile draft')
  await tools.press('Enter')
  await plan.press('Enter')
  const labelBox = (await planLabel.boundingBox())!
  const sendBox = (await send.boundingBox())!
  expect(labelBox.x + labelBox.width).toBeLessThan(sendBox.x)
  expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(320)
  await send.click()
  await expect.poll(() => fixture.frames.filter(frame => frame.method === 'turn/start').map(frame => frame.params))
    .toMatchObject([{ collaborationMode: { mode: 'plan' }, input: [{ text: 'Mobile draft' }] }])
})

test('manages names, native pins, receipts and archived history without losing the draft', { tag: ['@threads', '@history', '@composer', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  await page.goto('/')
  await expect(page).toHaveTitle('Codex WebUI')
  const pinned = page.getByRole('heading', { name: 'Pinned', exact: true })
  await expect.poll(() => fixture.frames.some(frame => frame.method === 'thread/list' && frame.params?.sectionId === pinId)).toBe(true)
  await expect(pinned).toHaveCount(0)
  await expect(page.getByText('No pinned threads.', { exact: true })).toHaveCount(0)
  const alphaRow = page.locator('.thread-row').filter({ has: page.locator('[data-thread-id=alpha]') })
  await alphaRow.locator('.thread').click()
  await expect(page).toHaveTitle('Alpha - alpha - Codex WebUI')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Keep this draft through archive')
  const actions = page.locator('#thread-actions-dialog')
  const open = page.getByRole('button', { name: 'Conversation actions' })

  await open.focus()
  await page.keyboard.press('Enter')
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  await actions.getByRole('button', { name: 'Rename' }).click()
  await expect(actions.getByRole('textbox', { name: 'Thread name' })).toHaveValue('Alpha')
  await actions.getByRole('textbox', { name: 'Thread name' }).fill('Cancel this name')
  await page.keyboard.press('Escape')
  expect(fixture.frames.some(frame => frame.method === 'thread/name/set')).toBe(false)
  await actions.getByRole('button', { name: 'Rename' }).click()
  await actions.getByRole('textbox', { name: 'Thread name' }).fill('  Renamed <thread>  ')
  await actions.getByRole('button', { name: 'Save name' }).click()
  await expect(page.locator('#title')).toHaveText('Renamed <thread>')
  await expect(page).toHaveTitle('Renamed <thread> - alpha - Codex WebUI')
  await expect(alphaRow.getByAltText('Unread', { exact: true })).toHaveCount(0)
  await actions.getByRole('button', { name: 'Pin', exact: true }).click()
  await expect(pinned).toBeVisible()
  await expect(page.locator('#threads > h3 + .thread-row [data-thread-id=alpha]')).toBeVisible()
  await actions.getByRole('button', { name: 'Close' }).click()
  await page.reload()
  await expect(page.locator('#title')).toHaveText('Renamed <thread>')
  await expect(page.locator('#threads > h3 + .thread-row [data-thread-id=alpha]')).toBeVisible()
  await expect(alphaRow.getByAltText('Unread', { exact: true })).toHaveCount(0)
  await open.click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  await actions.getByRole('button', { name: 'Unpin' }).click()
  await expect(actions.getByRole('button', { name: 'Pin', exact: true })).toBeVisible()
  await expect(pinned).toHaveCount(0)
  await expect(page.getByText('No pinned threads.', { exact: true })).toHaveCount(0)
  await actions.getByRole('button', { name: 'Archive', exact: true }).click()
  await expect(actions).toContainText('Their history remains available')
  await actions.getByRole('button', { name: 'Archive', exact: true }).click()
  await expect(actions.getByRole('button', { name: 'Restore' })).toBeVisible()
  await actions.getByRole('button', { name: 'Close' }).click()
  await expect(alphaRow).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await expect(page.locator('#thread-status')).toContainText('Archived conversation')
  await expect(draft).toHaveValue('Keep this draft through archive')

  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  await page.getByRole('button', { name: 'Archived conversations', exact: true }).click()
  await expect(alphaRow).toBeVisible()
  await expect(page.locator('[data-thread-id=gamma]')).toBeVisible()
  await expect(page.locator('#more-threads')).toHaveText('More archived conversations')
  await expect(page.locator('#more-threads .ui-icon')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('#thread-status')).toContainText('Archived conversation')
  await expect(page.getByLabel('Conversation history')).toContainText('Older history')
  expect(fixture.frames.filter(frame => frame.method === 'thread/unarchive')).toHaveLength(0)
  await open.click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  await actions.getByRole('button', { name: 'Restore' }).click()
  await actions.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  await expect(draft).toHaveValue('Keep this draft through archive')
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
})

test('can load the next pinned page when the current provider has no visible pins', { tag: ['@threads', '@providers'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.populateSidebarViews()
  fixture.prependOtherProviderPin()
  await page.goto('/')
  const heading = page.getByRole('heading', { name: 'Pinned', exact: true })
  await expect(heading).toBeVisible()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  await page.getByLabel('Filter threads by provider').selectOption('fixture-provider')
  const more = page.getByRole('button', { name: 'More pinned threads', exact: true })
  await expect(more).toBeEnabled()
  await expect(heading).toHaveCount(0)
  await expect(page.getByText('No pinned threads.', { exact: true })).toHaveCount(0)
  await more.click()
  await expect(heading).toBeVisible()
  await expect(page.locator('#threads > h3 + .thread-row [data-thread-id=pinned-sidebar]')).toBeVisible()
})

test('searches native titles and messages, then returns to the regular list', { tag: ['@threads', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  await page.goto('/')
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  const search = page.getByRole('searchbox', { name: 'Search threads' })
  await search.fill('Beta')
  await expect(page.locator('[data-thread-id=beta]')).toBeVisible()
  await expect(page.locator('[data-thread-id=alpha]')).toHaveCount(0)
  await search.fill('a')
  const more = page.getByRole('button', { name: 'More results' })
  await expect(more).toBeEnabled()
  await expect(more).toHaveText('More results')
  await expect(more.locator('.ui-icon')).toHaveCount(0)
  await more.click()
  await expect(page.locator('[data-thread-id=beta]')).toBeVisible()
  await search.fill('missing query')
  await expect(page.getByText('No matching threads.')).toBeVisible()
  await page.getByLabel('Search scope').selectOption('messages')
  await search.fill('message needle')
  await page.locator('[data-thread-id=beta]').click()
  await expect(page.locator('#title')).toHaveText('Beta')
  await search.clear()
  await expect(page.locator('[data-thread-id=beta]')).toBeVisible()
  expect(fixture.frames.some(frame => frame.method === 'thread/search'
    && frame.params?.searchTerm === 'message needle')).toBe(true)
})

for (const early of [true, false]) {
  test(`directory search can select ${early ? 'a fetched group during' : 'a later group after'} native pagination`, { tag: ['@threads', '@protocol'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    fixture.useNativeSidebar()
    const first = { ...beta, cwd: '/first/api' }
    const last = { ...gamma, cwd: '/later/api' }
    fixture.setSidebarPages([
      [null, pageOf([alpha, first], 'next-directory-page')],
      ['next-directory-page', pageOf([], 'last-directory-page')],
      ['last-directory-page', pageOf([last])],
    ])
    const release = fixture.holdThreadPage(params => params.cursor === 'next-directory-page')
    await page.goto('/#/thread/alpha')
    await expect(page.locator('[data-thread-id=beta]')).toBeVisible()
    const draft = page.getByRole('textbox', { name: 'Message' })
    await draft.fill('Native draft')
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
    await page.getByLabel('Search scope').selectOption('directories')
    const search = page.getByRole('searchbox', { name: 'Search directories' })
    const results = page.getByRole('group', { name: 'Matching directories' })
    await search.fill('API')
    const available = results.getByRole('button', { name: 'api /first/api', exact: true })
    const later = results.getByRole('button', { name: 'api /later/api', exact: true })
    await expect(available).toBeEnabled()
    await expect(page.locator('#directory-search-status')).toHaveText('Loading directories…')
    await expect.poll(() => fixture.frames.some(frame => frame.params?.cursor === 'next-directory-page')).toBe(true)
    await expect(later).toHaveCount(0)

    const selected = early ? first : last
    if (early) {
      await search.press('ArrowDown')
      await expect(available).toBeFocused()
      await page.keyboard.press('Enter')
      release()
    } else {
      release()
      await expect(later).toBeVisible()
      await expect(page.locator('#directory-search-status')).toBeHidden()
      await later.click()
    }
    const group = page.locator('#threads').getByRole('region', { name: selected.cwd, exact: true })
    await expect(group.getByRole('heading')).toBeFocused()
    await expect(group.locator(`[data-thread-id=${selected.id}]`)).toBeInViewport()
    await expect(page).toHaveURL(/#\/thread\/alpha$/)
    await expect(draft).toHaveValue('Native draft')
    const list = fixture.frames.filter(frame => frame.method === 'thread/list')
    expect(list.filter(frame => !frame.params?.archived && !frame.params?.sectionId)
      .map(frame => frame.params?.cursor)).toEqual(early ? [null, 'next-directory-page']
        : [null, 'next-directory-page', 'last-directory-page'])
    expect(fixture.frames.some(frame => frame.method === 'thread/search' || frame.params?.searchTerm)).toBe(false)
  })
}

test('opens deep links on a Pages path and navigates Back and Forward on mobile', { tag: ['@threads', '@history', '@mobile'] }, async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  await page.goto('/codex-webui-v2/#/thread/beta')
  await expect(page.locator('#title')).toHaveText('Beta')
  await expect(page.locator('#threads')).toBeHidden()
  expect(fixture.frames.some(frame => frame.params?.cursor === 'page-two')).toBe(false)
  await page.getByRole('textbox', { name: 'Message' }).fill('Beta draft')
  await page.getByRole('button', { name: 'Conversation actions' }).click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  await page.getByRole('button', { name: 'Copy thread link' }).click()
  await expect(page.locator('#thread-action-notice')).toHaveText('Thread link copied.')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(page.url())
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await expect(page).toHaveURL(/\/codex-webui-v2\/#\/thread\/beta$/)
  await page.locator('[data-thread-id=alpha]').click()
  await expect(page).toHaveURL(/\/codex-webui-v2\/#\/thread\/alpha$/)
  await page.goBack()
  await expect(page.locator('#title')).toHaveText('Beta')
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Beta draft')
  await page.reload()
  await page.goForward()
  await expect(page.locator('#title')).toHaveText('Alpha')
  await page.goto('/codex-webui-v2/#/thread/unknown')
  await expect(page.locator('#error')).toContainText('Could not synchronize conversation history.')
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await expect(page.locator('[data-thread-id=alpha]')).toBeVisible()
})

test('pending work survives search and archive actions stay disabled while a thread is running', { tag: ['@threads', '@approvals-subagents', '@composer'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  await page.goto('/')
  await page.locator('[data-thread-id=alpha]').click()
  await page.getByRole('textbox', { name: 'Message' }).fill('Run in Alpha')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Stop' })).toBeEnabled()
  fixture.request('command', 'item/commandExecution/requestApproval', {
    threadId: 'alpha', turnId: 'live', itemId: 'cmd', command: 'echo fixture',
  })
  await page.locator('#approval-dialog').getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Conversation actions' }).click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  await expect(page.locator('#thread-actions-dialog').getByRole('button', { name: 'Archive' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  await page.getByRole('searchbox').fill('Beta')
  await page.locator('[data-thread-id=beta]').click()
  await expect(page.getByRole('region', { name: 'Pending approvals' })).toContainText('echo fixture')
  expect(fixture.frames.filter(frame => frame.method === 'thread/archive')).toHaveLength(0)
  expect(fixture.responses.size).toBe(0)
})

test('retired endpoint history and search never open threads on the replacement socket', { tag: ['@threads', '@connection', '@history'] }, async ({ page, baseURL }) => {
  const remoteEndpoint = 'wss://replacement.example.test/codex/ws'
  const local = await installFixture(page, new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href, false, true)
  const remote = await installFixture(page, remoteEndpoint, false, true)
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('Alpha')
  await page.locator('[data-thread-id=beta]').click()
  await expect(page.locator('#title')).toHaveText('Beta')
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  const search = page.getByRole('searchbox', { name: 'Search threads' })
  await search.fill('local query')
  await expect.poll(() => local.frames.some(frame => frame.params?.searchTerm === 'local query')).toBe(true)
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await page.getByLabel('WebSocket URL').fill(remoteEndpoint)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await expect(search).toHaveValue('')
  await page.goBack()
  await expect(page).toHaveURL(/#\/$/)
  await expect(page.locator('#title')).toHaveText('Conversation')
  expect(remote.frames.some(frame => frame.method === 'thread/resume' || frame.params?.searchTerm)).toBe(false)
})

test('directory search retires candidates when changing connection destinations', { tag: ['@threads', '@connection'] }, async ({ page, baseURL }) => {
  const replacement = 'wss://replacement.example.test/codex/ws'
  await installFixture(page, new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href)
  const remote = await installFixture(page, replacement)
  await page.goto('/')
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  await page.getByLabel('Search scope').selectOption('directories')
  await page.getByRole('searchbox', { name: 'Search directories' }).fill('alpha')
  const candidate = page.getByRole('button', { name: 'alpha /workspace/alpha', exact: true })
  await expect(candidate).toBeEnabled()
  const oldButton = await candidate.elementHandle()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await page.getByLabel('WebSocket URL').fill(replacement)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await expect(page.getByRole('searchbox', { name: 'Search threads' })).toHaveValue('')
  await expect(candidate).toHaveCount(0)
  await oldButton!.evaluate(button => button.click())
  await expect(page).toHaveURL(/#\/$/)
  expect(remote.frames.some(frame => frame.method === 'thread/resume' || frame.method === 'thread/start')).toBe(false)
})

test('keeps pending approvals accessible in a mobile sidebar with no search results', { tag: ['@threads', '@approvals-subagents', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('Alpha')
  fixture.request('command', 'item/commandExecution/requestApproval', {
    threadId: 'alpha', turnId: 'recent', itemId: 'cmd', command: 'echo pending in sidebar',
  })
  await page.locator('#approval-dialog').getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  await page.getByRole('searchbox').fill('no match')
  await expect(page.getByText('No matching threads.')).toBeVisible()
  await page.getByRole('button', { name: 'Pending approvals' }).click()
  await expect(page.getByRole('dialog', { name: 'Command approval' })).toContainText('echo pending in sidebar')
  expect(fixture.responses.size).toBe(0)
})

for (const mobile of [false, true]) {
  test.describe(mobile ? 'Mobile taps' : 'Desktop clicks', () => {
    test.use({ hasTouch: mobile, isMobile: mobile, viewport: mobile
      ? { width: 390, height: 760 } : { width: 1440, height: 900 } })

    test('dismiss menus outside while preserving control actions and focus', { tag: ['@threads', '@approvals-subagents', ...(mobile ? ['@mobile'] : [])] }, async ({ page }) => {
      const fixture = await installFixture(page, '**/codex/ws', false, true)
      await page.goto('/#/thread/alpha')
      const press = (target: Locator, position?: { x: number; y: number }) =>
        mobile ? target.tap({ position }) : target.click({ position })
      const title = page.locator('#title')
      const history = page.locator('#scroll')
      const tools = page.getByLabel('Attachments', { exact: true })
      const attachmentMenu = page.locator('.attachment-menu')
      const attachFiles = attachmentMenu.getByRole('button', { name: 'Attach files', exact: true })
      const workspaceFiles = attachmentMenu.getByRole('button', { name: 'Workspace files', exact: true })
      const workspace = page.getByRole('dialog', { name: 'Workspace files' })
      const closeWorkspace = workspace.getByRole('button', { name: 'Close', exact: true })
      const tooltip = 'Selected files upload immediately. If Attachment directory is blank, uploads go directly into the current thread’s working directory. Uploaded files are referenced by server path.'
      const recheckHint = 'Recheck Python in Workspace files.'
      const draft = page.getByRole('textbox', { name: 'Message' })
      const execution = page.getByRole('dialog', { name: 'Execution settings' })
      const heading = page.locator('.history-heading')
      const refresh = heading.getByRole('button', { name: 'Refresh list' })
      const listOptions = page.getByLabel('List options', { exact: true })
      const view = page.getByRole('radiogroup', { name: 'Sidebar view' })
      const threadView = view.getByText('Threads', { exact: true })
      const sort = page.getByLabel('Thread sort order', { exact: true })
      const betaRow = page.locator('#threads [data-thread-id=beta]')

      await expect(title).toHaveText('Alpha')
      await press(tools)
      await expect(attachmentMenu).toBeVisible()
      await expect(attachmentMenu.getByText(tooltip, { exact: true })).toHaveCount(0)
      await expect(attachFiles).toBeEnabled()
      await expect(attachFiles).toHaveAttribute('title', tooltip)
      await expect(attachFiles).toHaveAccessibleDescription(tooltip)

      await press(workspaceFiles)
      await expect(workspace.getByText(/Python operations unavailable/)).toBeVisible()
      await press(closeWorkspace)
      await expect(workspaceFiles).toBeFocused()
      await expect(attachFiles).toBeDisabled()
      await expect(attachFiles).toHaveAttribute('title', `${tooltip}\n${recheckHint}`)
      await expect(attachFiles).toHaveAccessibleDescription(`${tooltip} ${recheckHint}`)

      fixture.enableWorkspaceCommands()
      await press(workspaceFiles)
      await press(workspace.getByRole('button', { name: 'Recheck Python' }))
      await expect(workspace.getByText(/Python 3.11.1 on linux/)).toBeVisible()
      await press(closeWorkspace)
      await expect(workspaceFiles).toBeFocused()
      await expect(attachFiles).toBeEnabled()
      await expect(attachFiles).toHaveAttribute('title', tooltip)
      await expect(attachFiles).toHaveAccessibleDescription(tooltip)
      await attachFiles.focus()
      await expect(attachFiles).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(attachmentMenu).toBeHidden()
      await expect(tools).toBeFocused()

      await press(tools)
      await expect(attachmentMenu).toBeVisible()
      await press(tools)
      await expect(attachmentMenu).toBeHidden()
      await press(tools)
      await press(history, { x: 10, y: 100 })
      await expect(attachmentMenu).toBeHidden()
      await press(tools)
      // Tap the draft between the open menu and the composer view buttons.
      await press(draft, { x: 261, y: 12 })
      await expect(attachmentMenu).toBeHidden()
      await expect(draft).toBeFocused()
      await page.keyboard.insertText('Continue typing')
      await expect(draft).toHaveValue('Continue typing')
      await press(tools)
      await page.getByRole('button', { name: 'Execution settings' }).press('Escape')
      await expect(attachmentMenu).toBeHidden()
      await expect(tools).toBeFocused()

      await press(tools)
      await press(page.getByRole('button', { name: 'Execution settings' }))
      await expect(execution).toBeVisible()
      await press(execution.getByRole('button', { name: 'Done' }))
      await expect(execution).toBeHidden()
      await expect(attachmentMenu).toBeHidden()
      await expect(tools).toBeFocused()

      if (mobile) {
        await press(tools)
        await press(page.locator('#show-threads'))
        await expect(attachmentMenu).toBeHidden()
      }
      await expect(refresh).toBeHidden()
      await expect(listOptions).toBeVisible()
      const rightGap = await heading.evaluate(node =>
        node.getBoundingClientRect().right - node.querySelector('summary')!.getBoundingClientRect().right)
      expect(rightGap).toBeCloseTo(0)
      await listOptions.press('Enter')
      await page.keyboard.press('Tab')
      await expect(refresh).toBeFocused()
      await expect(view).toBeVisible()
      await press(listOptions)
      await expect(view).toBeHidden()
      await press(listOptions)
      await press(threadView)
      await expect(view.getByRole('radio', { name: 'Threads', exact: true })).toBeChecked()
      await sort.selectOption('title-desc')
      await expect(sort).toHaveValue('title-desc')
      await expect(view).toBeVisible()
      await sort.press('Escape')
      await expect(view).toBeHidden()
      await expect(listOptions).toBeFocused()

      await press(listOptions)
      if (mobile) {
        await press(page.locator('#sidebar-backdrop'), { x: 375, y: 200 })
        await expect(view).toBeHidden()
        await expect(page.locator('#show-threads')).toBeFocused()
        await press(page.locator('#show-threads'))
        await expect(view).toBeHidden()
      } else {
        await press(history, { x: 10, y: 100 })
        await expect(view).toBeHidden()
        await expect(history).toBeFocused()
      }
      await press(listOptions)
      await press(betaRow)
      await expect(page.locator('#history-options[open]')).toHaveCount(0)
      await expect(title).toHaveText('Beta')
      await expect(mobile ? title : betaRow).toBeFocused()

      if (!mobile) {
        const alphaRow = page.locator('#threads [data-thread-id=alpha]')
        await press(tools)
        await press(alphaRow)
        await expect(attachmentMenu).toBeHidden()
        await expect(title).toHaveText('Alpha')
        await expect(alphaRow).toBeFocused()
      } else {
        await press(page.locator('#show-threads'))
      }

      await press(page.getByRole('button', { name: 'Sidebar options', exact: true }))
      await press(page.getByRole('button', { name: 'Search and Filters', exact: true }))
      await press(page.getByRole('button', { name: 'Archived conversations', exact: true }))
      await expect(listOptions).toBeVisible()
      await press(listOptions)
      await expect(refresh).toBeVisible()
      await expect(view).toBeHidden()
    })
  })
}

test('switches project sort orders, restores the choice on reload and moves projects in manual order', { tag: ['@threads', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  await page.goto('/')
  const listOptions = page.locator('#history-options summary')
  await listOptions.click()
  await page.getByRole('radio', { name: 'Projects', exact: true }).check()
  const sort = page.getByLabel('Project sort order')
  const projects = page.locator('.project-name')
  const moveUp = page.getByRole('button', { name: 'Move Project A up' })
  const moveDown = page.getByRole('button', { name: 'Move Project A down' })
  const b = page.getByRole('button', { name: 'Toggle Project B', exact: true })
  await expect(sort).toHaveValue('recencyAt')
  await expect(projects).toHaveText(['Project A', 'Project B'])
  await expect(moveDown).toHaveCount(0)
  await b.click()
  await listOptions.click()
  await sort.focus()
  await sort.selectOption('position')
  await expect(projects).toHaveText(['Project B', 'Project A'])
  await expect(b).toHaveAttribute('aria-expanded', 'false')
  await expect(sort).toBeFocused()
  await expect(moveUp).toBeEnabled()
  await expect(moveDown).toBeDisabled()

  await page.reload()
  await listOptions.click()
  await expect(sort).toHaveValue('position')
  await expect(projects).toHaveText(['Project B', 'Project A'])
  await moveUp.click()
  await expect(projects).toHaveText(['Project A', 'Project B'])
  await moveDown.click()
  await expect(projects).toHaveText(['Project B', 'Project A'])
  expect(fixture.frames.filter(frame => frame.method === 'project/move').map(frame => frame.params))
    .toEqual(['project-b', null].map(beforeProjectId => ({ projectId: 'project-a', beforeProjectId })))

  await listOptions.click()
  await sort.selectOption('recencyAt')
  await expect(projects).toHaveText(['Project A', 'Project B'])
  await expect(moveUp).toHaveCount(0)
  await expect(moveDown).toHaveCount(0)
})

test('renders Tabler project actions in both themes on a narrow screen and keeps keyboard controls', { tag: ['@threads', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await installFixture(page, '**/codex/ws', false, true, true)
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('Alpha')
  await page.getByRole('button', { name: 'Threads', exact: true }).press('Enter')
  await expectTablerIcon(page.getByRole('button', { name: 'Close threads' }), 'x')
  await selectProjectsView(page)
  const project = page.getByRole('region', { name: 'Project A' })
  await expect(project).toBeVisible()
  const options = page.locator('#history-options')
  await options.locator('summary').click()
  await expect(options).toHaveAttribute('open')
  await page.getByLabel('Project sort order').selectOption('position')
  await options.locator('summary').click()
  const toggle = project.getByRole('button', { name: 'Toggle Project A' })
  const operations = [
    ['New thread in Project A', 'plus'],
    ['Edit project Project A', 'pencil'],
    ['Move Project A up', 'arrow-up'],
    ['Move Project A down', 'arrow-down'],
    ['Delete project Project A', 'trash'],
  ]
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expectTablerIcon(toggle, 'chevron-down')
    for (const [label, name] of operations) {
      const button = project.getByRole('button', { name: label, exact: true })
      await expect(button).toHaveAttribute('title', label)
      await expect(button).toHaveAccessibleName(label)
      if (name === 'arrow-down') await expect(button).toBeDisabled()
      else await expect(button).toBeEnabled()
      await expectTablerIcon(button, name)
      const size = await button.boundingBox()
      expect(size!.width).toBeGreaterThanOrEqual(44)
      expect(size!.height).toBeGreaterThanOrEqual(44)
    }
    await toggle.press('Enter')
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expectTablerIcon(toggle, 'chevron-right')
    await expect(project.getByRole('button', { name: 'Edit project Project A' })).toBeHidden()
    await toggle.press('Space')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  }
  const edit = project.getByRole('button', { name: 'Edit project Project A' })
  await edit.press('Enter')
  await expect(page.locator('#project-dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(edit).toBeFocused()
})

test('uses a right-aligned project pagination icon through loading, more and retry states', { tag: ['@threads', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.populateSidebarViews()
  await page.goto('/')
  await selectProjectsView(page)
  const project = page.getByRole('region', { name: 'Project A' })
  const button = (label: string) => project.getByRole('button', { name: label, exact: true })
  const releaseFirst = fixture.holdThreadPage(params => params.projectId === 'project-a' && !params.cursor)
  const load = button('Load project threads')
  await expectThreadPageButton(load, 'Load project threads')
  const size = await load.boundingBox()
  expect(size!.width).toBe(24)
  expect(size!.height).toBe(24)
  await load.click()
  const loading = button('Loading project threads…')
  await expect(loading).toBeDisabled()
  await expectThreadPageButton(loading, 'Loading project threads…')
  await page.mouse.move(0, 0)
  releaseFirst()

  const more = button('More project threads')
  await expectThreadPageButton(more, 'More project threads')
  const releaseNext = fixture.holdThreadPage(params => params.projectId === 'project-a' && params.cursor === 'page-two')
  await more.click()
  await expect(loading).toBeDisabled()
  await page.mouse.move(0, 0)
  releaseNext(true)
  const retry = button('Retry project threads')
  await expectThreadPageButton(retry, 'Retry project threads')
  await retry.click()
  await expect(more).toBeVisible()
  await more.click()
  await expect(more).toBeVisible()
  await more.click()
  await expect(more).toBeHidden()
  await expect(project.locator('[data-thread-id=delta]')).toBeVisible()
})

test('creates, edits and reorders native projects with a browsable server workspace', { tag: ['@threads', '@workspace', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.failProjectList()
  await page.goto('/')
  await selectProjectsView(page)
  await expect(page.locator('[data-thread-id=alpha]')).toBeVisible()
  const retry = page.getByRole('button', { name: 'Retry loading projects' })
  await expectThreadPageButton(retry, 'Retry loading projects')
  await retry.click()
  const a = page.getByRole('region', { name: 'Project A' })
  const b = page.getByRole('region', { name: 'Project B' })
  await expect(a.locator('[data-thread-id=alpha]')).toBeVisible()
  await b.getByRole('button', { name: 'Load project threads' }).click()
  await expect(b.getByText('No conversations in this project.')).toBeVisible()

  await page.locator('#history-options summary').click()
  await page.getByRole('button', { name: 'New project' }).click()
  const dialog = page.locator('#project-dialog')
  await expect(dialog.getByRole('heading')).toBeFocused()
  await dialog.getByLabel('Project name').fill('Team <ü>')
  const root = dialog.getByLabel(/Workspace root on/)
  await root.fill('/workspace')
  await dialog.getByRole('button', { name: 'Browse directory' }).click()
  await dialog.getByRole('button', { name: 'private' }).click()
  await expect(dialog.getByText(/You can still enter an absolute path/)).toBeVisible()
  await expect(root).toHaveValue('/workspace')
  await dialog.getByRole('button', { name: 'Retry directory' }).click()
  await expect(dialog.getByRole('button', { name: 'Retry directory' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Parent directory' }).click()
  await dialog.getByRole('button', { name: 'Team ü' }).click()
  await dialog.getByRole('button', { name: 'Use this directory' }).click()
  await expect(root).toHaveValue('/workspace/Team ü')
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: 'New project' })).toBeFocused()
  expect(fixture.frames.find(frame => frame.method === 'project/create')?.params).toMatchObject({
    name: 'Team <ü>', roots: [{ path: '/workspace/Team ü' }],
  })
  const team = page.getByRole('region', { name: 'Team <ü>' })
  await team.getByRole('button', { name: 'Edit project Team <ü>' }).click()
  await dialog.getByLabel('Project name').fill('Renamed project')
  await dialog.getByText('Project metadata', { exact: true }).click()
  await dialog.getByLabel(/Metadata as a JSON/).fill('{"kind":"fixture"}')
  await dialog.getByRole('button', { name: 'Save project' }).click()
  await expect(dialog).toBeHidden()
  await page.locator('#history-options summary').click()
  await page.getByLabel('Project sort order').selectOption('position')
  const changed = page.getByRole('region', { name: 'Renamed project' })
  await changed.getByRole('button', { name: 'Move Renamed project up' }).click()
  await expect.poll(() => page.locator('.project-group').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))))
    .toEqual(['Project B', 'Renamed project', 'Project A'])
  const toggle = a.getByRole('button', { name: 'Toggle Project A', exact: true })
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(toggle).toBeFocused()
  await page.reload()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(a.locator('[data-thread-id=alpha]')).toBeHidden()
  expect(fixture.frames.filter(frame => frame.method === 'thread/readState/update')).toHaveLength(0)
})

test('keeps the conversation actions button borderless and shows keyboard focus on desktop and mobile', { tag: ['@threads', '@mobile'] }, async ({ page }) => {
  await installFixture(page, '**/codex/ws', false, true)
  await page.goto('/#/thread/alpha')
  const actions = page.getByRole('button', { name: 'Conversation actions' })
  const history = page.getByLabel('Conversation history', { exact: true })

  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 760 }]) {
    await page.setViewportSize(viewport)
    await expect(actions).toBeVisible()
    await expect(actions).toHaveCSS('border-width', '0px')
    await history.focus()
    await page.keyboard.press('Shift+Tab')
    await expect(actions).toBeFocused()
    await expect(actions).toHaveCSS('outline-style', 'solid')
    await expect(actions).toHaveCSS('outline-width', '2px')
  }
})

test('centers Tabler menu icons in both themes and opens the corresponding actions', { tag: ['@threads', '@fork', '@providers', '@goals-skills'] }, async ({ page }) => {
  await installFixture(page, '**/codex/ws', false, true)
  await page.setViewportSize({ width: 1440, height: 900 })
  const svg = page.waitForResponse(response => iconPath('dots').test(new URL(response.url()).pathname))
  await page.goto('/#/thread/alpha')
  expect((await svg).ok()).toBe(true)
  const listOptions = page.getByLabel('List options', { exact: true })
  const view = page.getByRole('radiogroup', { name: 'Sidebar view' })
  const dialog = page.locator('#thread-actions-dialog')
  const rowAction = (id: string) => page.locator('.thread-row')
    .filter({ has: page.locator(`[data-thread-id=${id}]`) }).getByRole('button', { name: 'Thread actions', exact: true })
  const actions = [
    { trigger: page.getByRole('button', { name: 'Conversation actions' }), name: 'Alpha' },
    { trigger: rowAction('alpha'), name: 'Alpha' },
    { trigger: rowAction('beta'), name: 'Beta' },
  ]
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    for (const trigger of [listOptions, ...actions.map(({ trigger }) => trigger)]) {
      const icon = trigger.locator('.ui-icon.icon-dots[aria-hidden=true]')
      await expect(icon).toBeVisible()
      await expect(icon).toHaveCSS('mask-image', iconPath('dots'))
      await expect(icon).toHaveCSS('width', '16px')
      await expect(icon).toHaveCSS('height', '16px')
      const layout = await icon.evaluate(node => {
        const parent = node.parentElement!
        const glyph = node.getBoundingClientRect()
        const control = parent.getBoundingClientRect()
        return {
          dx: glyph.left + glyph.width / 2 - (control.left + control.width / 2),
          dy: glyph.top + glyph.height / 2 - (control.top + control.height / 2),
          iconColor: getComputedStyle(node).backgroundColor,
          textColor: getComputedStyle(parent).color,
        }
      })
      expect(layout.dx).toBeCloseTo(0, 0)
      expect(layout.dy).toBeCloseTo(0, 0)
      expect(layout.iconColor).toBe(layout.textColor)
    }

    for (const activate of [(trigger: Locator) => trigger.click(), (trigger: Locator) => trigger.press('Enter')]) {
      await activate(listOptions)
      await expect(view).toBeVisible()
      await listOptions.press('Escape')
      await expect(view).toBeHidden()
      for (const { trigger, name } of actions) {
        await activate(trigger)
        await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
        await expect(dialog.getByRole('heading', { name, exact: true })).toBeVisible()
        // Wait for the dialog's close handler to restore focus before activating another trigger.
        await Promise.all([
          dialog.evaluate(node => new Promise<void>(resolve => {
            node.addEventListener('close', () => resolve(), { once: true })
          })),
          dialog.getByRole('button', { name: 'Close', exact: true }).click(),
        ])
        await expect(dialog).toBeHidden()
        await expect(trigger).toBeFocused()
      }
    }
  }
})

test('preserves project thread history, draft, and cwd through moves, pinning, archive and project deletion', { tag: ['@threads', '@history', '@composer', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  await page.goto('/')
  await selectProjectsView(page)
  const projectA = page.getByRole('region', { name: 'Project A' })
  const projectB = page.getByRole('region', { name: 'Project B' })
  const alphaLink = page.locator('[data-thread-id=alpha]')
  await projectA.locator('[data-thread-id=alpha]').click()
  await expect(page.locator('#conversation-project')).toHaveText('Project A')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Keep this draft')
  const open = page.getByRole('button', { name: 'Conversation actions' })
  const actions = page.locator('#thread-actions-dialog')
  const close = () => actions.getByRole('button', { name: 'Close', exact: true }).click()
  const move = async (id: string) => {
    await actions.getByRole('button', { name: 'Move to Project' }).click()
    await actions.getByLabel('Destination project').selectOption(id)
    await actions.getByRole('button', { name: 'Move to Project' }).click()
    await expect(actions.getByRole('button', { name: 'Close', exact: true })).toBeVisible()
  }
  await open.click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  await move('project-b')
  await expect(page.locator('#conversation-project')).toHaveText('Project B')
  await expect(projectB.locator('[data-thread-id=alpha]')).toBeVisible()
  await expect(alphaLink).toHaveCount(1)
  await actions.getByRole('button', { name: 'Pin', exact: true }).click()
  await expect(alphaLink).toContainText('Project B')
  await expect(projectB.locator('[data-thread-id=alpha]')).toHaveCount(0)
  await actions.getByRole('button', { name: 'Unpin' }).click()
  await expect(projectB.locator('[data-thread-id=alpha]')).toBeVisible()
  await move('')
  await expect(page.locator('#conversation-project')).toBeHidden()
  await move('project-b')
  await actions.getByRole('button', { name: 'Archive', exact: true }).click()
  await actions.getByRole('button', { name: 'Archive', exact: true }).click()
  await expect(actions.getByRole('button', { name: 'Restore' })).toBeVisible()
  await expect(page.locator('#conversation-project')).toHaveText('Project B')
  await actions.getByRole('button', { name: 'Restore' }).click()
  await expect(projectB.locator('[data-thread-id=alpha]')).toBeVisible()
  await close()

  await projectB.getByRole('button', { name: 'Delete project Project B' }).click()
  const deletion = page.locator('#project-dialog')
  await expect(deletion).toContainText('workspace files are preserved')
  await deletion.getByRole('button', { name: 'Delete project', exact: true }).click()
  await expect(projectB).toHaveCount(0)
  await expect(alphaLink).toBeVisible()
  await expect(page.locator('#conversation-project')).toBeHidden()
  await expect(page.locator('#cwd')).toHaveText('/workspace/alpha')
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await expect(draft).toHaveValue('Keep this draft')
  expect(fixture.frames.filter(frame => frame.method === 'thread/metadata/update').map(frame => frame.params))
    .toEqual(['project-b', '', 'project-b'].map(projectId => ({ threadId: 'alpha', projectId })))
  expect(fixture.frames.filter(frame => frame.method === 'thread/archive')).toHaveLength(1)
})

for (const width of [1280, 390]) {
  test(`uses the same draft height and focuses near the action row at ${width}px`, { tag: ['@composer', '@threads', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    await installFixture(page)
    const draft = page.getByRole('textbox', { name: 'Message' })
    const actions = page.locator('.composer-actions')

    for (const [route, heading] of [['/thread/alpha', 'Alpha'], ['/new', 'New thread']]) {
      await page.goto('/#' + route)
      // Hash navigation reuses the textarea. Wait for the route to render and settle its initial focus.
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible()
      await expect(draft).toBeEditable()
      await expect(draft).toHaveValue('')
      await expect(page.locator('#sidebar-backdrop')).toBeHidden()
      const empty = (await draft.boundingBox())!
      expect(empty.height).toBe(80)

      for (const value of ['', 'One line']) {
        await draft.fill(value)
        await draft.evaluate(node => node.blur())
        await expect(draft).not.toBeFocused()
        const row = (await actions.boundingBox())!
        await page.mouse.click(empty.x + empty.width / 2, row.y - 8)
        await expect(draft).toBeFocused()
        await expect(draft).toHaveValue(value)
      }
    }
  })

  test(`grows the New thread draft after minimizing an existing composer at ${width}px`, {
    tag: ['@composer', '@threads', ...(width < 768 ? ['@mobile'] : [])],
  }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    await installFixture(page)
    await page.goto('/#/thread/alpha')
    const draft = page.getByRole('textbox', { name: 'Message' })
    const restore = page.getByRole('button', { name: 'Show message input' })
    await draft.fill('Existing draft')
    await page.getByRole('button', { name: 'Hide message input' }).click()
    await expect(restore).toBeVisible()

    if (width < 768) await page.locator('#show-threads').click()
    await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeVisible()
    await expect(draft).toBeEditable()
    await expect(draft).toHaveValue('')
    await expect(restore).toBeHidden()
    const initialHeight = (await draft.boundingBox())!.height
    await draft.fill('New thread draft\n'.repeat(10))
    await expect.poll(async () => (await draft.boundingBox())!.height).toBeGreaterThan(initialHeight)

    await draft.press('Escape')
    await expect(page).toHaveURL(/#\/thread\/alpha$/)
    await expect(draft).toBeHidden()
    await restore.click()
    await expect(draft).toHaveValue('Existing draft')
  })

  test(`matches expanded Composer layout and keeps equal body padding at ${width}px`, {
    tag: ['@composer', '@threads', ...(width < 768 ? ['@mobile'] : [])],
  }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    await installFixture(page, '**/codex/ws', false, true, true)
    await page.goto('/#/thread/alpha')
    const history = page.getByLabel('Conversation history')
    await expect(history.getByText('Recent history')).toBeVisible()
    const composer = page.getByRole('form', { name: 'Composer' })
    const draft = composer.getByRole('textbox', { name: 'Message' })
    const expand = composer.locator('#expand-composer')
    const list = composer.getByRole('button', { name: 'Threads', exact: true })
    const sidebar = page.locator('#sidebar')
    const resizeHandle = page.locator('#sidebar-resize')
    const toolbar = page.locator('main > .toolbar')
    const settings = page.getByRole('region', { name: 'New thread settings' })
    const directory = settings.getByLabel('Working directory on the App Server host')
    const project = settings.getByLabel('Project', { exact: true })
    const closeThreads = page.getByRole('button', { name: 'Close threads' })
    const text = '画面幅に合わせて入力欄と操作ボタンの間隔を確認します'.repeat(12)
    const measure = () => draft.evaluate(node => {
      const { paddingLeft, paddingRight } = getComputedStyle(node)
      const left = parseFloat(paddingLeft)
      const right = parseFloat(paddingRight)
      return {
        left, right, clientWidth: node.clientWidth, textWidth: node.clientWidth - left - right,
        composer: node.closest('form')!.getBoundingClientRect().toJSON(),
        draft: node.getBoundingClientRect().toJSON(),
      }
    })
    const restored = async () => {
      await expect(expand).toHaveAttribute('aria-expanded', 'false')
      await expect(draft).toBeFocused()
      await expect(draft).toHaveValue(text)
    }

    await draft.fill(text)
    const existingNormal = await measure()
    await expand.click()
    const existingExpanded = await measure()
    await expect(draft).toHaveValue(text)
    if (width >= 768) {
      const model = composer.locator('#pick-model')
      const choices = composer.locator('#model-choices')
      await model.click()
      await expect(choices).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(choices).toBeHidden()
      await expect(model).toBeFocused()
      await expect(expand).toHaveAttribute('aria-expanded', 'true')
    }
    await expand.click()
    await restored()
    await expect(history).toBeVisible()

    if (width < 768) await page.locator('#show-threads').click()
    await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
    if (width < 768) await settings.getByRole('button', { name: 'Thread settings' }).click()
    await project.selectOption('project-b')
    await directory.fill('/workspace/Team ü')
    await draft.fill(text)
    const newNormal = await measure()
    await expect(composer.getByRole('button', { name: 'Hide message input' })).toBeHidden()
    await expand.click()
    const newExpanded = await measure()
    await test.info().attach('composer layout and text area', {
      body: JSON.stringify({ width, existingNormal, existingExpanded, newNormal, newExpanded }),
      contentType: 'application/json',
    })
    for (const measured of [existingNormal, existingExpanded, newNormal, newExpanded]) {
      expect(measured.left).toBe(12)
      expect(measured.right).toBe(12)
    }
    if (width === 390) {
      expect(existingExpanded.clientWidth).toBe(356)
      expect(existingExpanded.textWidth).toBe(332)
    }
    expect(newExpanded.composer).toEqual(existingExpanded.composer)
    expect(newExpanded.draft).toEqual(existingExpanded.draft)
    expect(newExpanded.draft.height).toBeGreaterThan(newNormal.draft.height)
    for (const hidden of [sidebar, resizeHandle, toolbar, settings]) await expect(hidden).toBeHidden()
    await expect(draft).toHaveValue(text)
    await expect(draft).toBeFocused()
    const visibleActions = composer.locator('.composer-view-actions button:visible')
    expect(await visibleActions.evaluateAll(buttons => buttons.map(button => button.id)))
      .toEqual(['show-threads-from-expanded', 'expand-composer'])
    await expect(expand).toHaveAccessibleName('Exit expanded input')
    const [listBox, restoreBox, editorBox] = await Promise.all(
      [list, expand, composer.locator('#composer-editor')].map(node => node.boundingBox()),
    )
    expect(listBox!.x + listBox!.width).toBe(restoreBox!.x)
    expect(listBox!.y).toBe(restoreBox!.y)
    expect(restoreBox!.x + restoreBox!.width).toBeCloseTo(editorBox!.x + editorBox!.width - 1.6, 0)
    expect(restoreBox!.y).toBeCloseTo(editorBox!.y + 1.6, 0)

    const preservedSettings = async () => {
      await expect(settings).toBeVisible()
      await expect(project).toBeVisible()
      await expect(project).toHaveValue('project-b')
      await expect(directory).toHaveValue('/workspace/Team ü')
    }
    await expand.click()
    await restored()
    await preservedSettings()
    await expand.click()
    await draft.press('Escape')
    await restored()
    await preservedSettings()
    await expand.click()
    await page.mouse.click(3, 3)
    await expect(page.locator('body')).toBeFocused()
    await page.keyboard.press('Escape')
    await restored()
    await preservedSettings()
    if (width >= 768) await closeThreads.click()
    await expect(sidebar).toBeHidden()
    await expand.click()
    await list.click()
    await expect(sidebar).toBeVisible()
    await expect(page).toHaveURL(/#\/new/)
    if (width < 768) {
      await expect(page.locator('#sidebar-backdrop')).toBeVisible()
      await closeThreads.click()
      await expect(sidebar).toBeHidden()
    } else await expect(resizeHandle).toBeVisible()
    await expect(expand).toHaveAttribute('aria-expanded', 'false')
    await expect(draft).toHaveValue(text)
    await preservedSettings()
  })

  test(`places New thread settings in the message area above the bottom composer at ${width}px`, { tag: ['@composer', '@providers', '@threads', '@workspace', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 640 })
    const fixture = await installFixture(page, '**/codex/ws', false, true, true)
    fixture.populateWorkspaceDirectories(30)
    await page.goto('/#/thread/alpha')
    const history = page.getByLabel('Conversation history')
    const timeline = history.locator('#timeline')
    await expect(history.getByText('Recent history')).toBeVisible()
    const historyTop = (await history.boundingBox())!.y
    const messageArea = (await timeline.boundingBox())!
    const openThreads = page.getByRole('button', { name: 'Threads', exact: true })
    if (width < 768) await openThreads.click()
    await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()

    const settings = page.getByRole('region', { name: 'New thread settings' })
    const fieldset = settings.locator('fieldset')
    const directory = settings.getByLabel('Working directory on the App Server host')
    const project = settings.getByLabel('Project', { exact: true })
    const provider = settings.locator('#pick-provider')
    const options = settings.getByRole('button', { name: 'Thread settings' })
    const browse = settings.getByRole('button', { name: 'Browse directory' })
    const composer = page.getByRole('form', { name: 'Composer' })
    const draft = composer.getByRole('textbox', { name: 'Message' })
    const send = composer.getByRole('button', { name: 'Send', exact: true })
    await expect(history).toBeHidden()
    await expect(settings).toBeVisible()
    await expect(directory).toBeVisible()
    await expect(composer.locator('#new-thread-settings')).toHaveCount(0)
    await expect(composer.locator('#pick-provider')).toHaveCount(0)
    const settingsBox = (await settings.boundingBox())!
    const fieldsetBox = (await fieldset.boundingBox())!
    const composerBox = (await composer.boundingBox())!
    const main = (await page.getByRole('main').boundingBox())!
    expect(settingsBox.y).toBeCloseTo(historyTop, 0)
    expect(settingsBox.y + settingsBox.height).toBeCloseTo(composerBox.y, 0)
    expect(fieldsetBox.x).toBeCloseTo(messageArea.x, 0)
    expect(fieldsetBox.width).toBeCloseTo(messageArea.width, 0)
    expect(main.y + main.height - composerBox.y - composerBox.height).toBeCloseTo(10.4, 0)

    if (width < 768) {
      await expect(options).toHaveAttribute('aria-expanded', 'false')
      await expect(project).toBeHidden()
      await expect(provider).toBeHidden()
      await expect(browse).toBeHidden()
      await options.click()
      await expect(options).toHaveAttribute('aria-expanded', 'true')
    } else {
      await expect(options).toBeHidden()
      const projectBox = (await project.boundingBox())!
      const directoryBox = (await directory.boundingBox())!
      const providerBox = (await provider.boundingBox())!
      const workspaceBox = (await settings.locator('#thread-workspace').boundingBox())!
      expect(projectBox.y).toBeCloseTo(directoryBox.y, 0)
      expect(projectBox.x + projectBox.width).toBeLessThan(directoryBox.x)
      expect(providerBox.x).toBeCloseTo(projectBox.x, 0)
      expect(providerBox.y).toBeGreaterThan(projectBox.y + projectBox.height)
      expect(workspaceBox.x).toBeCloseTo(directoryBox.x, 0)
    }
    await expect(provider).toBeVisible()

    await project.selectOption('project-b')
    await expect(directory).toHaveValue('/workspace')
    await browse.click()
    await expect(settings.getByRole('button', { name: 'Folder 30', exact: true })).toBeAttached()
    const scrollTop = await settings.evaluate(node => {
      node.scrollTop = node.scrollHeight
      return node.scrollTop
    })
    expect(scrollTop).toBeGreaterThan(0)
    expect((await composer.boundingBox())!.y).toBeCloseTo(composerBox.y, 0)
    await settings.getByRole('button', { name: 'Team ü', exact: true }).click()
    await expect(directory).toHaveValue('/workspace/Team ü')
    if (width < 768) {
      await options.click()
      await expect(project).toBeHidden()
      await expect(provider).toBeHidden()
      await expect(browse).toBeHidden()
      await expect(directory).toBeVisible()
      await expect(directory).toHaveValue('/workspace/Team ü')
      await options.click()
      await expect(project).toBeVisible()
      await expect(provider).toBeVisible()
      await expect(browse).toBeVisible()
    }

    await draft.fill('Start in this workspace')
    await composer.getByRole('button', { name: 'Expand message input' }).click()
    await expect(settings).toBeHidden()
    await expect(draft).toHaveValue('Start in this workspace')
    await composer.getByRole('button', { name: 'Exit expanded input' }).click()
    await expect(settings).toBeVisible()
    await expect(project).toHaveValue('project-b')
    await expect(directory).toHaveValue('/workspace/Team ü')
    await expect(draft).toHaveValue('Start in this workspace')
    await send.click()
    await expect(history.getByText('Start in this workspace')).toBeVisible()
    await expect(settings).toBeHidden()
    expect(fixture.frames.filter(frame => frame.method === 'thread/start').map(frame => frame.params))
      .toEqual([{ cwd: '/workspace/Team ü', projectId: 'project-b', historyMode: 'paginated' }])

    if (width < 768) await openThreads.click()
    await page.locator('#threads [data-thread-id=alpha]').click()
    await expect(history.getByText('Recent history')).toBeVisible()
    expect((await history.boundingBox())!.y).toBeCloseTo(settingsBox.y, 0)
    expect((await timeline.boundingBox())!.width).toBeCloseTo(fieldsetBox.width, 0)
  })
}

test('updates the working directory through mobile browsing and creates one project thread', { tag: ['@threads', '@workspace', '@mobile', '@composer', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/')
  await selectProjectsView(page)
  await page.getByRole('button', { name: 'New thread in Project B' }).click()
  const dialog = page.locator('#new-thread-settings')
  const path = dialog.getByLabel(/Working directory/)
  await expect(path).toBeVisible()
  await page.getByRole('button', { name: 'Thread settings' }).click()
  await expect(path).toHaveValue('/workspace')
  const project = dialog.getByLabel('Project', { exact: true })
  await expect(project).toHaveValue('project-b')
  expect((await project.boundingBox())!.y).toBeLessThan((await path.boundingBox())!.y)
  const browse = dialog.getByRole('button', { name: 'Browse directory' })
  const parent = dialog.getByRole('button', { name: 'Parent directory' })
  const team = dialog.getByRole('button', { name: 'Team ü', exact: true })
  const late = dialog.getByRole('button', { name: 'Late directory' })
  await path.fill('/slow')
  await browse.click()
  await expect(dialog.getByText('Loading directories…')).toBeVisible()
  await expect.poll(() => fixture.frames.filter(frame => frame.method === 'fs/readDirectory' && frame.params?.path === '/slow').length).toBe(1)
  await path.fill('/workspace/Team ü')
  fixture.releaseDirectory()
  await expect(late).toBeVisible()
  await expect(path).toHaveValue('/workspace/Team ü')
  const close = dialog.getByRole('button', { name: 'Close directory browser' })
  await close.click()
  await expect(close).toBeHidden()
  await expect(path).toBeFocused()

  await path.fill('/slow')
  await browse.click()
  await path.fill('/workspace')
  await browse.click()
  await expect(team).toBeVisible()
  fixture.releaseDirectory()
  await team.click()
  await expect(late).toHaveCount(0)
  await expect(path).toHaveValue('/workspace/Team ü')
  await parent.click()
  await expect(path).toHaveValue('/workspace')
  await dialog.getByRole('button', { name: 'private', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Retry directory' })).toBeVisible()
  await expect(path).toHaveValue('/workspace')
  await parent.click()
  await team.click()
  await expect(path).toHaveValue('/workspace/Team ü')
  await expect(dialog.getByRole('button', { name: 'Use this directory' })).toHaveCount(0)
  await expect(close).toBeVisible()
  await project.selectOption('project-a')
  await expect(path).toHaveValue('/workspace/Team ü')
  await project.selectOption('project-b')
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await createEmptyThread(page)
  await expect(dialog).toBeHidden()
  await expect(page.locator('#conversation-project')).toHaveText('Project B')
  await expect(page).toHaveURL(/#\/thread\/new$/)
  expect(fixture.frames.filter(frame => frame.method === 'thread/start').map(frame => frame.params))
    .toEqual([{ cwd: '/workspace/Team ü', projectId: 'project-b', historyMode: 'paginated' }])
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
})

test('isolates the new draft from a running conversation across Back, tabs and reload', { tag: ['@threads', '@composer', '@persistence'] }, async ({ page, context }) => {
  const fixture = await installFixture(context, '**/codex/ws', false, true, true)
  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Original draft')
  fixture.notify('turn/started', { threadId: 'alpha', turn: turn('original-turn', 'inProgress') })
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  const create = page.getByRole('link', { name: 'New thread', exact: true })
  await openSidebarOptions(page)
  await create.click()
  const newUrl = page.url()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('')
  const path = page.getByLabel('Working directory on the App Server host', { exact: true })
  const project = page.getByLabel('Project', { exact: true })
  const boxes = await Promise.all([project.boundingBox(), path.boundingBox()])
  expect(boxes[0]!.y).toBe(boxes[1]!.y)
  expect(boxes[1]!.width).toBeGreaterThan(boxes[0]!.width)
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
  await expect(page.getByRole('button', { name: 'Steer' })).toBeHidden()
  await draft.fill('   ')
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
  await draft.fill('@space')
  await draft.evaluate((input, data) => {
    const files = new DataTransfer()
    files.items.add(new File([Uint8Array.from(atob(data), char => char.charCodeAt(0))], 'ignored.png', { type: 'image/png' }))
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true }))
    input.dispatchEvent(new DragEvent('drop', { dataTransfer: files, bubbles: true, cancelable: true }))
  }, png.toString('base64'))
  await path.fill('/workspace/Team ü')
  await project.selectOption('project-b')
  await expect(path).toHaveValue('/workspace/Team ü')
  await page.goBack()
  await expect(draft).toHaveValue('Original draft')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Draft attachments' })).toBeHidden()

  await page.evaluate(() => { location.hash = '#/new' })
  await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeVisible()
  await expect(draft).toHaveValue('')
  await draft.fill('Direct link draft')
  await page.goBack()
  await expect(draft).toHaveValue('Original draft')

  await openSidebarOptions(page)
  await create.click()
  await expect(draft).toHaveValue('@space')
  await page.reload()
  await expect(draft).toHaveValue('@space')
  await expect(path).toHaveValue('/workspace/Team ü')
  await expect(project).toHaveValue('project-b')
  const other = await context.newPage()
  await other.goto(newUrl)
  await expect(other.getByRole('textbox', { name: 'Message' })).toHaveValue('')
  await other.close()
  expect(fixture.frames.some(frame => ['fuzzyFileSearch', 'thread/start', 'turn/start', 'turn/interrupt',
    'turn/steer'].includes(frame.method ?? ''))).toBe(false)
})

test('places Create first on desktop and mobile and opens an empty thread with the draft', { tag: ['@threads', '@composer', '@mobile'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.deferCreation()
  await page.goto('/#/new?cwd=%2Fworkspace%2Fnew')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const actions = page.locator('.composer-actions')
  const create = actions.getByRole('button', { name: 'Create new thread', exact: true })
  const model = actions.locator('#pick-model')
  const effort = actions.locator('#pick-effort')
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const attachments = page.getByLabel('Attachments', { exact: true })
  const mutations = () => fixture.frames.filter(frame => frame.method === 'thread/start' || frame.method === 'turn/start')
  const measureRow = (existing: boolean) => actions.evaluate((row, existing) => {
    const leading = row.querySelector(existing ? '.composer-tools > summary' : '#create-empty-thread')!
    const model = row.querySelector('#pick-model')!
    const effort = row.querySelector('#pick-effort')!
    const send = row.querySelector(existing ? '#send' : '#send-new-thread')!
    const icon = leading.querySelector('.ui-icon')!.getBoundingClientRect()
    const label = model.firstElementChild!.getBoundingClientRect()
    const [lead, pick, reasoning, submit] = [leading, model, effort, send].map(el => el.getBoundingClientRect())
    const css = getComputedStyle(row)
    return {
      display: css.display,
      gap: parseFloat(css.columnGap),
      leadingWidth: lead.width,
      leadingHeight: lead.height,
      leadingToModel: pick.left - lead.right,
      modelToEffort: reasoning.left - pick.right,
      iconToModelLabel: label.left - (icon.left + icon.width / 2),
      sendOffset: row.getBoundingClientRect().right - submit.right,
      centerOffsets: [pick, reasoning, submit].map(control =>
        (control.top + control.bottom - lead.top - lead.bottom) / 2),
    }
  }, existing)
  await expect(page.getByLabel('Working directory on the App Server host', { exact: true })).toBeVisible()
  await expect(draft).toHaveAttribute('placeholder', 'Type a message…')
  await expect(actions.locator(':scope > :first-child')).toHaveAttribute('id', 'create-empty-thread')
  await expect(create).toHaveAttribute('title', 'Create new thread')
  await expect(create).toHaveAttribute('aria-label', 'Create new thread')
  await expect(create).toHaveText('')
  await expectTablerIcon(create, 'check')
  await expect(create).toHaveCSS('border-top-width', '0px')
  await expect(create).toBeEnabled()
  await expect(send).toBeDisabled()
  await expect(attachments).toBeHidden()
  const widths = [1280, 390] as const
  const newRows = []
  for (const width of widths) {
    await page.setViewportSize({ width, height: 720 })
    await expect(create).toBeInViewport({ ratio: 1 })
    const rowBox = (await actions.boundingBox())!
    const createBox = (await create.boundingBox())!
    const draftBox = (await draft.boundingBox())!
    expect(createBox.x).toBeCloseTo(rowBox.x, 0)
    expect(createBox.y).toBeGreaterThanOrEqual(draftBox.y + draftBox.height)
    let previous = createBox
    for (const control of [model, effort, send]) {
      const box = (await control.boundingBox())!
      expect(previous.x + previous.width).toBeLessThanOrEqual(box.x)
      expect(createBox.y + createBox.height / 2).toBeCloseTo(box.y + box.height / 2, 0)
      previous = box
    }
    newRows.push(await measureRow(false))
    await draft.focus()
    await page.keyboard.press('Tab')
    await expect(create).toBeFocused()
    await expect(create).toHaveCSS('outline-style', 'solid')
    await expect(create).toHaveCSS('outline-width', '2px')
  }
  await draft.fill('New draft')
  expect(mutations()).toHaveLength(0)
  await create.click()
  await expect(create).toBeDisabled()
  await expect.poll(() => mutations().map(frame => frame.method)).toEqual(['thread/start'])
  fixture.releaseCreation()
  await expect(page).toHaveURL(/#\/thread\/new$/)
  await expect(draft).toHaveValue('New draft')
  await expect(create).toBeHidden()
  const measurements = []
  for (const [index, width] of widths.entries()) {
    await page.setViewportSize({ width, height: 720 })
    await expect(attachments).toBeVisible()
    measurements.push({ width, newThread: newRows[index], existingThread: await measureRow(true) })
  }
  await test.info().attach('composer action spacing', { body: JSON.stringify(measurements), contentType: 'application/json' })
  for (const { newThread, existingThread } of measurements) {
    expect(newThread).toEqual(existingThread)
    expect(newThread.display).toBe('flex')
    expect(newThread.gap).toBeCloseTo(5.6, 1)
    expect(newThread.leadingToModel).toBeCloseTo(5.6, 1)
    expect(newThread.modelToEffort).toBeCloseTo(5.6, 1)
    expect(newThread.sendOffset).toBeCloseTo(0, 1)
    for (const offset of newThread.centerOffsets) expect(offset).toBeCloseTo(0, 1)
  }
  await attachments.click()
  await expect(page.getByRole('button', { name: 'Attach images' })).toBeEnabled()
  await page.locator('#attachment-input').setInputFiles({ name: 'new.png', mimeType: 'image/png', buffer: png })
  await expect(page.getByRole('region', { name: 'Draft attachments' })).toContainText('new.png')
  await attachments.click()
  await page.getByRole('button', { name: 'Workspace files' }).click()
  const workspace = page.getByRole('dialog', { name: 'Workspace files' })
  await workspace.getByLabel('Search files in the conversation workspace').fill('space')
  await workspace.getByLabel('File search results').getByRole('button', { name: 'space é.txt' }).click()
  await workspace.getByRole('button', { name: 'Insert path reference' }).click()
  await expect(draft).toHaveValue('New draft "/workspace/new/space é.txt" ')
  expect(mutations().map(frame => frame.method)).toEqual(['thread/start'])
  await send.click()
  await expect.poll(() => mutations().map(frame => frame.method)).toEqual(['thread/start', 'turn/start'])
  expect(mutations()[1].params).toMatchObject({ threadId: 'new', input: [
    { type: 'text', text: 'New draft "/workspace/new/space é.txt" ' },
    { type: 'image' },
  ] })
})

test('validates and dispatches one first Send even after rapid clicks', { tag: ['@threads', '@composer', '@workspace', '@protocol', '@smoke'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.deferCreation()
  fixture.deferSubmit()
  await page.goto('/#/new?cwd=%2Fworkspace%2Fnew')
  await page.getByRole('textbox', { name: 'Message' }).fill('Send once')
  const send = page.getByRole('button', { name: 'Send' })
  await expect(send).toBeEnabled()
  await send.evaluate((button: HTMLButtonElement) => {
    button.click()
    button.click()
  })
  const mutations = () => fixture.frames.filter(frame => ['fs/getMetadata', 'thread/start', 'turn/start'].includes(frame.method ?? ''))
  await expect.poll(() => mutations().map(frame => frame.method)).toEqual(['fs/getMetadata', 'thread/start'])
  fixture.releaseCreation()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await expect.poll(() => mutations().map(frame => frame.method)).toEqual(['fs/getMetadata', 'thread/start', 'turn/start'])
  await expect(draft).toHaveValue('')
  await draft.fill('Send once')
  await expect(send).toBeDisabled()
  fixture.releaseSubmit()
  await expect(page.locator('[data-type=userMessage] .markdown')).toHaveText('Send once')
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeEnabled()
  await expect(draft).toHaveValue('Send once')
  expect(mutations().map(frame => frame.method)).toEqual(['fs/getMetadata', 'thread/start', 'turn/start'])
  expect(mutations()[2].params).toMatchObject({ threadId: 'new', input: [{ type: 'text', text: 'Send once' }] })
})

test('inserts a newline in expanded New thread input and submits on Enter in the normal view', { tag: ['@threads', '@composer'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/new?cwd=%2Fworkspace%2Fnew')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const requests = () => fixture.frames.filter(frame => frame.method === 'thread/start' || frame.method === 'turn/start')
  for (const modifier of ['Control', 'Alt', 'Meta']) {
    await draft.fill('First message')
    await expect(send).toBeEnabled()
    await draft.press(`${modifier}+Enter`)
    expect(requests()).toHaveLength(0)
  }
  await draft.fill('First message')
  const expand = page.locator('#expand-composer')
  const normalHeight = (await draft.boundingBox())!.height
  await expand.click()
  await expect.poll(async () => (await draft.boundingBox())!.height).toBeGreaterThan(normalHeight)
  await expect(send).toBeEnabled()
  await draft.press('Enter')
  await expect(draft).toHaveValue('First message\n')
  await expect(expand).toHaveAttribute('aria-expanded', 'true')
  await expect(page).toHaveURL(/#\/new\?/)
  expect(requests()).toHaveLength(0)
  await page.keyboard.insertText('Second line')
  await draft.press('Escape')
  await expect(expand).toHaveAttribute('aria-expanded', 'false')
  await draft.press('Enter')
  await expect(page).toHaveURL(/#\/thread\/new$/)
  await expect(page.locator('[data-type=userMessage] .markdown')).toHaveText('First message Second line')
  expect(requests()).toMatchObject([
    { method: 'thread/start', params: { cwd: '/workspace/new' } },
    { method: 'turn/start', params: { threadId: 'new', input: [{ type: 'text', text: 'First message\nSecond line' }] } },
  ])
})

for (const outcome of ['acknowledgment', 'rejection'] as const) {
  const width = outcome === 'rejection' ? 390 : 1280
  test(`restores New thread input before creation ${outcome} at ${width}px`, {
    tag: ['@threads', '@composer', '@protocol', ...(width === 390 ? ['@mobile'] : [])],
  }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    const fixture = await installFixture(page)
    fixture.deferCreation()
    await page.goto('/#/new?cwd=%2Fworkspace%2Fnew')
    const settings = page.getByRole('region', { name: 'New thread settings' })
    const draft = page.getByRole('textbox', { name: 'Message' })
    const expand = page.locator('#expand-composer')
    const send = page.getByRole('button', { name: 'Send', exact: true })
    const methods = () => fixture.frames.filter(frame => frame.method === 'thread/start' || frame.method === 'turn/start')
      .map(frame => frame.method)
    await draft.fill('First line')
    await expect(send).toBeEnabled()
    await expand.click()
    await draft.press('End')
    await draft.press('Enter')
    await page.keyboard.insertText('Second line')
    const text = 'First line\nSecond line'
    await expect(draft).toHaveValue(text)
    await expect(expand).toHaveAttribute('aria-expanded', 'true')
    expect(methods()).toEqual([])

    await send.click()
    await expect(expand).toHaveAttribute('aria-expanded', 'false')
    await expect(settings).toBeVisible()
    await expect(draft).toHaveValue(text)
    await expect(page.getByRole('status').filter({ hasText: 'Creating thread…' })).toBeVisible()
    await expect.poll(methods).toEqual(['thread/start'])

    if (outcome === 'rejection') {
      await expand.click()
      await expect(expand).toHaveAttribute('aria-expanded', 'true')
      fixture.rejectCreation()
      await expect(page.locator('#new-thread-error')).toHaveText('App Server rejected thread/start (RPC code -32602).')
      await expect(page).toHaveURL(/#\/new\?/)
      await expect(expand).toHaveAttribute('aria-expanded', 'false')
      await expect(settings).toBeVisible()
      await expect(settings.getByLabel('Working directory on the App Server host')).toHaveValue('/workspace/new')
      await expect(draft).toHaveValue(text)
      await expect(send).toBeEnabled()
      expect(methods()).toEqual(['thread/start'])
    } else {
      fixture.releaseCreation()
      await expect(page).toHaveURL(/#\/thread\/new$/)
      await expect(page.locator('[data-type=userMessage] .markdown')).toHaveText('First line Second line')
      expect(methods()).toEqual(['thread/start', 'turn/start'])
    }
  })
}

for (const returnTo of ['the same draft', 'a different draft'] as const) {
  test(`keeps a late creation rejection with its draft when returning to ${returnTo}`, {
    tag: ['@threads', '@composer', '@protocol', '@mobile'],
  }, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 760 })
    const fixture = await installFixture(page)
    fixture.deferCreation()
    const draft = page.getByRole('textbox', { name: 'Message' })
    const expand = page.locator('#expand-composer')
    const settings = page.getByRole('region', { name: 'New thread settings' })
    const directory = settings.getByLabel('Working directory on the App Server host')
    const error = page.locator('#new-thread-error')
    const send = page.getByRole('button', { name: 'Send', exact: true })
    const methods = () => fixture.frames.filter(frame => frame.method === 'thread/start' || frame.method === 'turn/start')
      .map(frame => frame.method)

    await page.goto('/#/new?cwd=%2Fworkspace%2Fother')
    await draft.fill('Other draft')
    await page.goto('/#/new?cwd=%2Fworkspace%2Fnew')
    await expect(directory).toHaveValue('/workspace/new')
    await draft.fill('Draft awaiting creation')
    await expand.click()
    await send.click()
    await expect(expand).toHaveAttribute('aria-expanded', 'false')
    await expect.poll(methods).toEqual(['thread/start'])

    await page.goBack()
    await expect(draft).toHaveValue('Other draft')
    if (returnTo === 'the same draft') {
      await page.goForward()
      await expect(draft).toHaveValue('Draft awaiting creation')
    }
    await expect(draft).toBeDisabled()
    await expand.click()
    await expect(expand).toHaveAttribute('aria-expanded', 'true')
    fixture.rejectCreation()
    await expect(draft).toBeEditable()

    if (returnTo === 'a different draft') {
      await expect(expand).toHaveAttribute('aria-expanded', 'true')
      await expect(draft).toHaveValue('Other draft')
      await expect(error).toBeHidden()
      await page.goForward()
    }
    await expect(expand).toHaveAttribute('aria-expanded', 'false')
    await expect(settings).toBeVisible()
    await expect(directory).toHaveValue('/workspace/new')
    await expect(error).toBeVisible()
    await expect(error).toHaveText('App Server rejected thread/start (RPC code -32602).')
    await expect(draft).toHaveValue('Draft awaiting creation')
    await expect(send).toBeEnabled()
    await expand.click()
    await expect(expand).toHaveAttribute('aria-expanded', 'true')
    await page.goBack()
    await expect(draft).toHaveValue('Other draft')
    await page.goForward()
    await expect(draft).toHaveValue('Draft awaiting creation')
    await expect(expand).toHaveAttribute('aria-expanded', 'true')
    expect(methods()).toEqual(['thread/start'])
  })
}

test('keeps the mobile thread drawer reachable after going back from expanded New thread', {
  tag: ['@threads', '@composer', '@mobile'],
}, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await installFixture(page)
  await page.goto('/#/')
  const sidebar = page.locator('#sidebar')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const expand = page.locator('#expand-composer')
  const directory = page.getByLabel('Working directory on the App Server host')
  await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
  await directory.fill('/workspace/new')
  await draft.fill('Preserved on browser Forward')
  await expand.click()
  await expect(sidebar).toBeHidden()

  await page.goBack()
  await expect(page).toHaveURL(/#\/$/)
  await expect(sidebar).toBeVisible()
  await page.goForward()
  await expect(expand).toHaveAttribute('aria-expanded', 'false')
  await expect(draft).toHaveValue('Preserved on browser Forward')
  await expect(directory).toHaveValue('/workspace/new')
})

test('keeps Escape reachable after going back between expanded New thread drafts on mobile', {
  tag: ['@threads', '@composer', '@mobile'],
}, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await installFixture(page)
  const draft = page.getByRole('textbox', { name: 'Message' })
  const expand = page.getByRole('button', { name: 'Expand message input' })
  const restore = page.getByRole('button', { name: 'Exit expanded input' })
  const settings = page.getByRole('region', { name: 'New thread settings' })
  const directory = settings.getByLabel('Working directory on the App Server host')
  const sidebar = page.locator('#sidebar')

  await page.goto('/#/new?cwd=%2Fworkspace%2Fbefore')
  await directory.fill('/workspace/preserved')
  await draft.fill('Previous draft')
  await page.goto('/#/new?cwd=%2Fworkspace%2Fafter')
  await draft.fill('Current draft')
  await expand.click()
  await expect(draft).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(restore).toBeFocused()

  await page.goBack()
  await expect(draft).toHaveValue('Previous draft')
  await expect(restore).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL(/#\/new\?cwd=%2Fworkspace%2Fbefore$/)
  await expect(expand).toBeVisible()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Previous draft')
  await expect(settings).toBeVisible()
  await expect(directory).toHaveValue('/workspace/preserved')
  await expect(sidebar).toBeHidden()
  await expect(page.locator('#sidebar-backdrop')).toBeHidden()
})

test('keeps expanded New thread controls reachable after resizing with a mobile drawer open', {
  tag: ['@threads', '@composer', '@mobile'],
}, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await installFixture(page)
  await page.goto('/#/new')
  const main = page.locator('main')
  const sidebar = page.locator('#sidebar')
  const backdrop = page.locator('#sidebar-backdrop')
  const composer = page.getByRole('form', { name: 'Composer' })
  const draft = composer.getByRole('textbox', { name: 'Message' })
  const expand = composer.getByRole('button', { name: 'Expand message input' })
  const restore = composer.getByRole('button', { name: 'Exit expanded input' })
  const threads = composer.getByRole('button', { name: 'Threads', exact: true })
  await page.locator('#show-threads').click()
  await expect(backdrop).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 760 })
  await expand.click()

  await page.setViewportSize({ width: 390, height: 760 })
  await expect(main).toHaveJSProperty('inert', false)
  await expect(backdrop).toBeHidden()
  await expect(sidebar).toBeHidden()
  await expect(restore).toBeVisible()
  await expect(draft).toBeFocused()
  await threads.click()
  await expect(sidebar).toBeVisible()
  await expect(backdrop).toBeVisible()
  await expect(main).toHaveJSProperty('inert', true)
  await page.getByRole('button', { name: 'Close threads' }).click()
  await expect(expand).toBeVisible()
})

test('fits the New thread draft to the reopened desktop sidebar from expanded input', {
  tag: ['@threads', '@composer'],
}, async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 760 })
  await installFixture(page, '**/codex/ws', false, true, true)
  await page.goto('/#/new')
  const settings = page.getByRole('region', { name: 'New thread settings' })
  const project = settings.getByLabel('Project', { exact: true })
  const directory = settings.getByLabel('Working directory on the App Server host')
  const closeThreads = page.getByRole('button', { name: 'Close threads' })
  const composer = page.getByRole('form', { name: 'Composer' })
  const draft = composer.getByRole('textbox', { name: 'Message' })
  const expand = composer.locator('#expand-composer')
  const threads = composer.getByRole('button', { name: 'Threads', exact: true })
  const text = '画面幅に合わせて入力欄と操作ボタンの間隔を確認します'.repeat(6).slice(0, 150)
  const measure = () => draft.evaluate(node => ({
    width: node.clientWidth,
    height: node.clientHeight,
    contentHeight: node.scrollHeight,
  }))
  await project.selectOption('project-b')
  await directory.fill('/workspace/new')
  await closeThreads.click()
  await draft.fill(text)
  const wide = await measure()
  await expand.click()
  await threads.click()
  const narrowed = await measure()
  await test.info().attach('draft dimensions with sidebar closed and reopened', {
    body: JSON.stringify({ wide, narrowed }),
    contentType: 'application/json',
  })

  expect(narrowed.width).toBeLessThan(wide.width)
  expect(narrowed.contentHeight).toBeGreaterThan(wide.contentHeight)
  expect(narrowed.height).toBe(narrowed.contentHeight)
  expect(narrowed.height).toBeLessThan(160)
  await expect(expand).toHaveAttribute('aria-expanded', 'false')
  await expect(closeThreads).toBeFocused()
  await expect(draft).toHaveValue(text)
  await expect(project).toHaveValue('project-b')
  await expect(directory).toHaveValue('/workspace/new')
})

test('saves a late creation draft without sending after leaving the Composer', { tag: ['@threads', '@composer', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.deferCreation()
  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Original draft')
  await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
  await page.getByLabel('Working directory on the App Server host', { exact: true }).fill(created.cwd)
  await draft.fill('Late first message')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect.poll(() => fixture.frames.filter(frame => frame.method === 'thread/start').length).toBe(1)
  await page.goBack()
  await expect(draft).toHaveValue('Original draft')
  fixture.releaseCreation()
  const newRow = page.locator('#threads [data-thread-id=new]')
  await expect(newRow).toBeVisible()
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await newRow.click()
  await expect(draft).toHaveValue('Late first message')
  await expect(page.locator('#error')).toContainText('Open this thread to send the saved first message.')
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
})

test('opens a folder link from the mobile drawer and returns to the original conversation', { tag: ['@threads', '@workspace', '@mobile'] }, async ({ page }) => {
  await installFixture(page, '**/codex/ws', false, true, true)
  await page.setViewportSize({ width: 390, height: 720 })
  await page.goto('/#/thread/alpha')
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await page.getByRole('link', { name: 'beta /workspace/beta', exact: true }).click()
  await expect(page).toHaveURL(/#\/new\?cwd=%2Fworkspace%2Fbeta$/)
  await expect(page.getByLabel('Working directory on the App Server host', { exact: true })).toHaveValue('/workspace/beta')
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled()
  await page.goBack()
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
})

test('opens the sidebar New thread link with the selected thread workspace and project', { tag: ['@threads', '@workspace'] }, async ({ page, context }) => {
  const fixture = await installFixture(context, '**/codex/ws', false, true, true)
  const cwd = '/second root/日本 #2 + more'
  const project = 'project 日本 & #2'
  fixture.setSidebarLinkTargets(cwd, project)
  await page.addInitScript(() => localStorage.setItem('codex-webui.v2.workspace', '/last used workspace'))
  const link = page.getByRole('link', { name: 'New thread', exact: true })
  const dialog = page.locator('#new-thread-settings')
  const directory = dialog.getByLabel(/Working directory/)
  const projectField = dialog.getByLabel('Project', { exact: true })
  const workspaceHash = `#/new?cwd=${encodeURIComponent(cwd)}`
  const combinedHash = `${workspaceHash}&project=${encodeURIComponent(project)}`
  await page.goto('/#/thread/beta')
  await openSidebarOptions(page)
  await expect(link).toHaveAttribute('href', workspaceHash)
  await link.press('Enter')
  await expect(directory).toHaveValue(cwd)
  await expect(projectField).toHaveValue('')
  await page.goBack()
  await expect(page).toHaveURL(/#\/thread\/beta$/)

  fixture.assignSidebarThread('beta', project)
  await openSidebarOptions(page)
  await expect(link).toHaveAttribute('href', combinedHash)
  const popup = context.waitForEvent('page')
  await link.click({ button: 'middle' })
  const other = await popup
  const otherDialog = other.locator('#new-thread-settings')
  await expect(other).toHaveURL(url => url.hash === combinedHash)
  await expect(otherDialog.getByLabel('Project', { exact: true })).toHaveValue(project)
  await expect(otherDialog.getByLabel(/Working directory/)).toHaveValue(cwd)
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  await other.close()
  await openSidebarOptions(page)
  await link.click()
  await expect(projectField).toHaveValue(project)
  await expect(directory).toHaveValue(cwd)
  await page.goBack()
  await expect(page).toHaveURL(/#\/thread\/beta$/)

  await page.goto('/#/')
  await openSidebarOptions(page)
  await expect(link).toHaveAttribute('href', '#/new')
  await link.click()
  await expect(directory).toHaveValue('/last used workspace')
  await expect(projectField).toHaveValue('')
  expect(fixture.frames.filter(frame => frame.method === 'thread/start')).toHaveLength(0)
})

test('opens sidebar links in place and in new tabs, preserving history and requiring confirmation', { tag: ['@threads', '@history'] }, async ({ page, context }) => {
  const fixture = await installFixture(context, '**/codex/ws', false, true, true)
  const cwd = '/workspace/日本 #1/'
  const projectId = 'project 日本 #1'
  fixture.setSidebarLinkTargets(cwd, projectId)
  const starts = () => fixture.frames.filter(frame => frame.method === 'thread/start')
  const dialog = page.locator('#new-thread-settings')
  const directory = dialog.getByLabel(/Working directory/)
  const folderHash = `#/new?cwd=${encodeURIComponent(cwd)}`
  const projectHash = `#/new?project=${encodeURIComponent(projectId)}`

  await page.goto('/codex-webui-v2/#/thread/alpha')
  await selectProjectsView(page)
  await expect(page).toHaveTitle('Alpha - alpha - Codex WebUI')
  const beta = page.locator('#threads').getByRole('link', { name: /^Beta \/workspace/ })
  await expect(beta).toHaveAttribute('href', '#/thread/beta')
  await beta.click({ button: 'right' })
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await page.keyboard.press('Escape')
  const threadPopup = context.waitForEvent('page')
  await beta.click({ modifiers: ['ControlOrMeta'] })
  const threadTab = await threadPopup
  await expect(threadTab).toHaveTitle('Beta - 日本 #1 - Codex WebUI')
  await expect(page).toHaveTitle('Alpha - alpha - Codex WebUI')
  await threadTab.close()
  await beta.click()
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  await expect(page).toHaveTitle('Beta - 日本 #1 - Codex WebUI')
  expect(starts()).toHaveLength(0)

  const project = page.getByRole('link', { name: 'Project B', exact: true })
  await expect(project).toHaveAttribute('href', projectHash)
  const projectPopup = context.waitForEvent('page')
  await project.click({ button: 'middle' })
  const projectTab = await projectPopup
  const projectDialog = projectTab.locator('#new-thread-settings')
  await expect(projectDialog.getByLabel('Project', { exact: true })).toHaveValue(projectId)
  await expect(projectDialog.getByLabel(/Working directory/)).toHaveValue('/workspace')
  await projectTab.keyboard.press('Escape')
  await expect(projectTab).toHaveURL(/#\/$/)
  await expect(projectTab).toHaveTitle('Codex WebUI')
  await projectTab.close()
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  await project.click()
  await expect(page).toHaveURL(url => url.hash === projectHash)
  await expect(directory).toHaveValue('/workspace')
  await expect(dialog.getByLabel('Project', { exact: true })).toHaveValue(projectId)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  expect(starts()).toHaveLength(0)

  await page.locator('#history-options summary').click()
  await page.getByRole('radio', { name: 'Directories' }).check()
  const unknown = page.getByRole('region', { name: 'Working directory unavailable' })
  await expect(unknown.getByRole('heading')).toHaveText('Working directory unavailable')
  await expect(unknown.locator('h3 a')).toHaveCount(0)
  const folder = page.getByRole('link', { name: `${workspaceBasename(cwd, 'linux')} ${cwd}`, exact: true })
  await expect(folder).toHaveAttribute('href', folderHash)
  const folderPopup = context.waitForEvent('page')
  await folder.click({ modifiers: ['ControlOrMeta'] })
  const folderTab = await folderPopup
  const folderDialog = folderTab.locator('#new-thread-settings')
  await expect(folderDialog.getByLabel(/Working directory/)).toHaveValue(cwd)
  await expect(folderDialog.getByLabel('Project', { exact: true })).toHaveValue('')
  await folderTab.keyboard.press('Escape')
  await expect(folderTab).toHaveURL(/#\/$/)
  await expect(folderTab).toHaveTitle('Codex WebUI')
  await folderTab.close()
  await folder.click()
  await expect(page).toHaveURL(url => url.hash === folderHash)
  await expect(directory).toHaveValue(cwd)
  await page.reload()
  await expect(directory).toHaveValue(cwd)
  await page.goBack()
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  await page.goForward()
  await expect(page).toHaveURL(url => url.hash === folderHash)
  await expect(directory).toHaveValue(cwd)
  await page.goBack()
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  await expect(dialog).toBeHidden()
  await page.goBack()
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await page.goForward()
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  expect(starts()).toHaveLength(0)

  await page.locator('#history-options summary').click()
  await page.getByRole('radio', { name: 'Projects' }).check()
  await project.click()
  await expect(directory).toHaveValue('/workspace')
  expect(starts()).toHaveLength(0)
  await createEmptyThread(page)
  await expect(page).toHaveURL(/#\/thread\/new$/)
  await expect(dialog).toBeHidden()
  expect(starts().map(frame => frame.params)).toEqual([expect.objectContaining({ cwd: '/workspace', projectId })])
  await page.goBack()
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  await page.goForward()
  await expect(page).toHaveURL(/#\/thread\/new$/)
  await expect(dialog).toBeHidden()
  expect(starts()).toHaveLength(1)
})

test('styles project and folder name links in both themes and keeps their keyboard focus outline', { tag: '@threads' }, async ({ page }) => {
  await installFixture(page, '**/codex/ws', false, true, true)
  await page.goto('/')
  await selectProjectsView(page)
  const thread = page.locator('#threads [data-thread-id=alpha]')
  const dialog = page.locator('#new-thread-settings')
  const expectLinkStyle = async (name: string, folder = false) => {
    const link = page.locator('#threads').getByRole('link', { name, exact: true })
    for (const [colorScheme, color] of [['light', 'rgb(13, 13, 13)'], ['dark', 'rgb(237, 237, 237)']] as const) {
      await page.emulateMedia({ colorScheme })
      await page.mouse.move(0, 0)
      await expect(thread).toHaveCSS('color', color)
      await expect(link).toHaveCSS('color', color)
      await expect(link).toHaveCSS('font-weight', '700')
      if (folder) {
        await expect(link.locator('.cwd-path')).toHaveCSS('color', colorScheme === 'light' ? 'rgb(93, 93, 93)' : 'rgb(205, 205, 205)')
      }
      await expect(link).toHaveCSS('text-decoration-line', 'none')
      await link.hover()
      await expect(link).toHaveCSS('color', color)
      await expect(link).toHaveCSS('text-decoration-line', 'none')
    }
    await link.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(link).toBeFocused()
    await expect(link).toHaveCSS('outline-style', 'solid')
    await expect(link).toHaveCSS('outline-width', '2px')
    await page.keyboard.press('Enter')
    await expect(dialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(link).toHaveCSS('text-decoration-line', 'none')
  }
  await expectLinkStyle('Project A')
  await page.locator('#history-options summary').click()
  await page.getByRole('radio', { name: 'Directories' }).check()
  await expectLinkStyle('alpha /workspace/alpha', true)
})

test('moves sidebar heading highlights with the selected thread, including collapsed projects', { tag: '@threads' }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.populateSidebarViews()
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await selectProjectsView(page)
  const threads = page.locator('#threads')
  const projectA = threads.getByRole('region', { name: 'Project A' })
  const projectB = threads.getByRole('region', { name: 'Project B' })
  const headerA = projectA.locator('.project-header')
  const headerB = projectB.locator('.project-header')
  const highlight = 'rgba(0, 0, 0, 0.05)'
  const transparent = 'rgba(0, 0, 0, 0)'
  const selectThread = async (id: string) => {
    const thread = threads.locator(`[data-thread-id=${id}]`)
    await thread.click()
    await page.mouse.move(0, 0)
    await expect(thread).toHaveAttribute('aria-current', 'true')
    await expect(thread.locator('..')).toHaveCSS('background-color', highlight)
  }

  await selectThread('alpha')
  await expect(headerA).toHaveCSS('background-color', highlight)
  const toggleA = projectA.getByRole('button', { name: 'Toggle Project A' })
  await toggleA.click()
  await expect(toggleA).toHaveAttribute('aria-expanded', 'false')
  await expect(headerA).toHaveCSS('background-color', highlight)
  await projectB.getByRole('button', { name: 'Load project threads' }).click()
  await selectThread('project-member')
  await expect(headerA).toHaveCSS('background-color', transparent)
  await expect(headerB).toHaveCSS('background-color', highlight)

  await page.locator('#history-options summary').click()
  await page.getByRole('radio', { name: 'Directories' }).check()
  const folderA = threads.getByRole('region', { name: '/workspace/a/repo' }).getByRole('heading')
  const folderB = threads.getByRole('region', { name: '/workspace/b/repo' }).getByRole('heading')
  await expect(folderA).toHaveCSS('background-color', highlight)
  await expect(folderB).toHaveCSS('background-color', transparent)
  await selectThread('beta')
  await expect(folderA).toHaveCSS('background-color', transparent)
  await expect(folderB).toHaveCSS('background-color', highlight)
  await selectThread('pinned-sidebar')
  await expect(folderA).toHaveCSS('background-color', highlight)
  await expect(folderB).toHaveCSS('background-color', transparent)

  await page.locator('#history-options summary').click()
  await page.getByRole('radio', { name: 'Projects' }).check()
  await expect(toggleA).toHaveAttribute('aria-expanded', 'false')
  await expect(headerA).toHaveCSS('background-color', highlight)
  await expect(headerB).toHaveCSS('background-color', transparent)
})

test('reports why a project link is unavailable and supports retry and browser Back', { tag: '@threads' }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.failProjectList()
  await page.goto('/#/')
  await page.goto('/#/new?project=project-missing')
  const dialog = page.locator('#new-thread-settings')
  const status = dialog.locator('#new-thread-project-status')
  await expect(status).toHaveText('Could not load the linked project. App Server rejected project/list (RPC code -32603).')
  await expect(page.locator('#send-new-thread')).toBeDisabled()
  await dialog.getByRole('button', { name: 'Retry loading projects' }).click()
  await expect(status).toHaveText('The linked project was not found on this App Server.')
  await expect(page.locator('#send-new-thread')).toBeDisabled()
  await page.goBack()
  await expect(page).toHaveURL(/#\/$/)
  await expect(dialog).toBeHidden()
  await expect(page).toHaveTitle('Codex WebUI')
  expect(fixture.frames.filter(frame => frame.method === 'thread/start')).toHaveLength(0)
})

test('marks explicitly opened list, search, history navigation, and archived threads as read', { tag: ['@threads', '@history', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  fixture.seedUnread('gamma')
  await page.goto('/')
  const threads = page.locator('#threads')
  const link = (id: string) => threads.locator(`[data-thread-id=${id}]`)
  const unread = (id: string) => link(id).getByAltText('Unread', { exact: true })
  const updates = () => fixture.frames.filter(frame => frame.method === 'thread/readState/update')
    .map(frame => [frame.params?.threadId, frame.params?.operation])
  const markUnread = async (id: string) => {
    await threads.locator(`[data-action-thread=${id}]`).click()
    await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
    const actions = page.locator('#thread-actions-dialog')
    await actions.getByRole('button', { name: 'Mark as unread' }).click()
    await actions.getByRole('button', { name: 'Close' }).click()
    await expect(unread(id)).toBeVisible()
  }

  await expect(unread('alpha')).toBeVisible()
  await link('alpha').click()
  await expect(unread('alpha')).toHaveCount(0)
  await markUnread('alpha')
  await link('beta').click()
  await markUnread('beta')
  await page.goBack()
  await expect(link('alpha')).toHaveAttribute('aria-current', 'true')
  await expect(unread('alpha')).toHaveCount(0)
  await page.goForward()
  await expect(link('beta')).toHaveAttribute('aria-current', 'true')
  await expect(unread('beta')).toHaveCount(0)

  await markUnread('alpha')
  const searchToggle = page.getByRole('button', { name: 'Search and Filters', exact: true })
  await openSidebarOptions(page)
  await searchToggle.click()
  await page.getByRole('searchbox', { name: 'Search threads' }).fill('Alpha')
  await expect(link('beta')).toHaveCount(0)
  await expect(unread('alpha')).toBeVisible()
  await link('alpha').click()
  await expect(unread('alpha')).toHaveCount(0)

  await page.goto('/?archive=1')
  await openSidebarOptions(page)
  await searchToggle.click()
  await page.getByRole('button', { name: 'Archived conversations', exact: true }).click()
  await expect(unread('gamma')).toBeVisible()
  await link('gamma').click()
  await expect(page.locator('#thread-status')).toContainText('Archived conversation')
  await expect(unread('gamma')).toHaveCount(0)
  expect(updates()).toEqual([
    ['alpha', { type: 'read' }], ['alpha', { type: 'unread' }], ['beta', { type: 'unread' }],
    ['alpha', { type: 'read' }], ['beta', { type: 'read' }], ['alpha', { type: 'unread' }],
    ['alpha', { type: 'read' }], ['gamma', { type: 'read' }],
  ])
})

test('reads a direct link to the saved selection but leaves restoration and reconnect read-only', { tag: ['@threads', '@connection', '@history', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  const updates = () => fixture.frames.filter(frame => frame.method === 'thread/readState/update')
  const unread = page.locator('#threads [data-thread-id=alpha]').getByAltText('Unread', { exact: true })
  const ready = () => expect(page.getByRole('textbox', { name: 'Message' })).toBeEditable()

  await page.goto('/#/thread/alpha')
  await expect.poll(() => updates().length).toBe(1)
  await page.getByRole('button', { name: 'Conversation actions' }).click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  const actions = page.locator('#thread-actions-dialog')
  await actions.getByRole('button', { name: 'Mark as unread' }).click()
  await actions.getByRole('button', { name: 'Close' }).click()
  await expect(unread).toBeVisible()

  await page.goto('/')
  await ready()
  await expect(unread).toBeVisible()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect.poll(() => fixture.sockets.length).toBe(3)
  await ready()
  await expect(unread).toBeVisible()
  expect(updates()).toHaveLength(2)

  await page.goto('/?direct=1#/thread/alpha')
  await expect.poll(() => updates().length).toBe(3)
  await expect(unread).toHaveCount(0)
  expect(updates().at(-1)?.params).toMatchObject({ threadId: 'alpha', operation: { type: 'read' } })
})

test('keeps a running thread and pending requests reachable during project navigation and search', { tag: ['@threads', '@approvals-subagents'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  await page.goto('/')
  await selectProjectsView(page)
  const a = page.getByRole('region', { name: 'Project A' })
  await a.locator('[data-thread-id=alpha]').click()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Start native test turn')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  fixture.request('pending', 'item/commandExecution/requestApproval', {
    threadId: 'alpha', turnId: 'live', itemId: 'command', command: 'pending review command',
  })
  await page.locator('#approval-dialog').getByRole('button', { name: 'Close' }).click()
  await a.getByRole('button', { name: 'Toggle Project A', exact: true }).click()
  await expect(a.locator('[data-thread-id=alpha]')).toHaveCount(0)
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  const search = page.getByRole('searchbox', { name: 'Search threads' })
  const filter = page.getByLabel('Title search project')
  await filter.selectOption('project-b')
  await search.fill('Alpha')
  await expect(page.getByText('No matching threads.')).toBeVisible()
  await filter.selectOption('project-a')
  await expect(page.locator('[data-thread-id=alpha]').getByAltText('Waiting for approval', { exact: true }))
    .toBeVisible()
  await page.getByLabel('Search scope').selectOption('messages')
  await search.fill('message needle')
  await expect(filter).toBeHidden()
  await page.locator('[data-thread-id=beta]').click()
  await expect(page.getByRole('region', { name: 'Pending approvals' })).toContainText('pending review command')
  await page.goBack()
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled()
  expect(fixture.frames.some(frame => frame.method === 'thread/list'
    && frame.params?.searchTerm === 'Alpha' && frame.params.projectId === 'project-a')).toBe(true)
  expect(fixture.frames.filter(frame => frame.method === 'thread/readState/update')).toHaveLength(1)
  expect(fixture.frames.some(frame => frame.method === 'turn/interrupt')).toBe(false)
})

test('uses endpoint-scoped project collapse preferences on a connection change', { tag: ['@threads', '@connection', '@persistence'] }, async ({ page, baseURL }) => {
  const endpoint = new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href
  const second = 'wss://project.example.test/codex/ws'
  const oldFixture = await installFixture(page, endpoint, false, true, true)
  const newFixture = await installFixture(page, second, false, true, true)
  await page.goto('/')
  await selectProjectsView(page)
  const project = page.getByRole('region', { name: 'Project A' })
  const toggle = project.getByRole('button', { name: 'Toggle Project A', exact: true })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Connection Settings' })
  await settings.getByLabel('WebSocket URL').fill(second)
  await settings.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await selectProjectsView(page)
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(project.locator('[data-thread-id=alpha]')).toBeVisible()
  expect(oldFixture.closed).toHaveLength(1)
  expect(newFixture.frames.filter(frame => frame.method === 'project/list')).toHaveLength(2)
})

test('shows sidebar status icons in order and updates them as execution and read state change', { tag: ['@threads', '@history'] }, async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  await page.goto('/')
  await page.locator('#history-options summary').click()
  await page.getByRole('radio', { name: 'Threads', exact: true }).check()
  await page.getByRole('separator', { name: 'Resize sidebar' }).press('Home')
  await expect(page.locator('#sidebar')).toHaveCSS('width', '260px')

  const row = page.locator('#threads [data-thread-id=alpha]')
  const title = row.locator('.thread-title')
  const unread = row.getByAltText('Unread', { exact: true })
  const running = row.getByAltText('Running', { exact: true })
  const updateStatus = (activeFlags: string[]) => fixture.notify('thread/status/changed', {
    threadId: 'alpha', status: { type: 'active', activeFlags },
  })
  await expect(unread).toBeVisible()
  await expect(unread).toHaveAttribute('src', iconPath('circle-filled'))
  expect(await unread.evaluate(async (image: HTMLImageElement) => {
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 16
    const context = canvas.getContext('2d')!
    context.drawImage(image, 0, 0, 16, 16)
    return {
      center: Array.from(context.getImageData(8, 8, 1, 1).data),
      nearTop: context.getImageData(8, 3, 1, 1).data[3],
      nearLeft: context.getImageData(3, 8, 1, 1).data[3],
    }
  })).toEqual({ center: [37, 104, 235, 255], nearTop: 0, nearLeft: 0 })
  fixture.notify('thread/name/updated', { threadId: 'alpha', threadName: 'A long thread title '.repeat(12).trim() })
  updateStatus([])
  await expect(running).toBeVisible()
  await expect(running).toHaveAttribute('src', iconPath('loader-2'))
  await expect.poll(() => running.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
  const unreadBox = (await unread.boundingBox())!
  const runningBox = (await running.boundingBox())!
  const titleBox = (await title.boundingBox())!
  for (const box of [unreadBox, runningBox]) {
    expect(box.width).toBe(16)
    expect(box.height).toBe(16)
    expect(box.y + box.height / 2).toBeCloseTo(titleBox.y + titleBox.height / 2)
  }
  expect(unreadBox.x + unreadBox.width).toBeLessThan(runningBox.x)
  expect(runningBox.x + runningBox.width).toBeLessThan(titleBox.x)
  expect(titleBox.width).toBeGreaterThan(0)
  await expect(title).toHaveCSS('text-overflow', 'ellipsis')
  await expect(title).toHaveCSS('white-space', 'nowrap')
  expect(await title.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
  await expect(row.locator('.thread-details small')).toHaveText(['/workspace/alpha'])

  const firstFrame = await running.screenshot()
  await expect.poll(async () => (await running.screenshot()).equals(firstFrame)).toBe(false)
  const runningUrl = await running.evaluate((image: HTMLImageElement) => image.src)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(() => running.evaluate((image: HTMLImageElement) => image.currentSrc))
    .toBe(`${runningUrl}?motion=reduce#still`)
  const stillFrame = await running.screenshot()
  // Compare frames far enough apart for the spinner to have moved under normal motion settings.
  await page.waitForTimeout(300)
  expect((await running.screenshot()).equals(stillFrame)).toBe(true)

  for (const [flag, label] of [
    ['waitingOnUserInput', 'Waiting for input'], ['waitingOnApproval', 'Waiting for approval'],
  ]) {
    updateStatus([flag])
    const waiting = row.getByAltText(label, { exact: true })
    await expect(waiting).toBeVisible()
    await expect(waiting).toHaveAttribute('title', label)
    await expect(waiting).toHaveAttribute('src', iconPath('exclamation-circle'))
    await expect(running).toHaveCount(0)
    await expect(unread).toBeVisible()
  }
  updateStatus([])
  await expect(running).toBeVisible()
  await page.locator('#threads [data-action-thread=alpha]').click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  const actions = page.locator('#thread-actions-dialog')
  await actions.getByRole('button', { name: 'Mark as read', exact: true }).click()
  await expect(unread).toHaveCount(0)
  await expect(running).toBeVisible()
  await actions.getByRole('button', { name: 'Close' }).click()
  fixture.notify('thread/status/changed', { threadId: 'alpha', status: { type: 'idle' } })
  await expect(row.getByRole('img')).toHaveCount(0)
  await expect(row.locator('.thread-heading > :first-child')).toHaveClass('thread-title')

  fixture.notify('turn/started', { threadId: 'alpha', turn: turn('sidebar-turn', 'inProgress') })
  await expect(running).toBeVisible()
  fixture.notify('turn/completed', { threadId: 'alpha', turn: turn('sidebar-turn', 'completed') })
  await expect(running).toHaveCount(0)
})

for (const view of ['Directories', 'Threads', 'Projects', 'Pinned'] as const) {
  test(`keeps the running loader connected in ${view} through sidebar updates`, { tag: ['@threads', '@history'] }, async ({ page }) => {
    const fixture = await installFixture(page, '**/codex/ws', false, true, true)
    fixture.populateSidebarViews()
    const id = view === 'Pinned' ? 'pinned-sidebar' : 'alpha'
    fixture.seedUnread(id)
    await page.goto('/')
    const sidebar = page.locator('#threads')
    if (view !== 'Pinned') {
      await page.locator('#history-options summary').click()
      await page.getByRole('radio', { name: view, exact: true }).check()
    }
    const link = sidebar.locator(`[data-thread-id=${id}]`)
    const other = sidebar.locator('[data-thread-id=beta]')
    await expect(link).toBeVisible()
    fixture.notify('thread/status/changed', { threadId: id, status: { type: 'active', activeFlags: [] } })
    const running = link.getByAltText('Running', { exact: true })
    await expect(running).toBeVisible()
    await expect(link.getByAltText('Unread')).toBeVisible()
    const loader = await running.evaluateHandle(image => {
      const ancestors = new Set<Node>()
      for (let node: Node | null = image; node && node !== document.body; node = node.parentNode) {
        ancestors.add(node)
      }
      const picture = image.parentElement
      const row = image.closest('.thread-row')
      const removals: string[] = []
      const record = (records: MutationRecord[]) => {
        for (const entry of records) {
          if (entry.type === 'attributes') removals.push(entry.attributeName!)
          for (const node of entry.removedNodes) {
            if (ancestors.has(node)) removals.push(node.nodeName)
          }
        }
      }
      const observer = new MutationObserver(record)
      observer.observe(document.body, { childList: true, subtree: true })
      observer.observe(image, { attributes: true, attributeFilter: ['src'] })
      return {
        check(current: HTMLElement) {
          record(observer.takeRecords())
          observer.disconnect()
          return {
            same: current === image && current.parentElement === picture && current.closest('.thread-row') === row,
            removals,
          }
        },
      }
    })
    await other.press('Enter')
    await expect(other).toHaveAttribute('aria-current', 'true')
    await expect(other).toBeFocused()

    const menu = sidebar.locator(`[data-action-thread=${id}]`)
    await menu.click()
    await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
    const actions = page.locator('#thread-actions-dialog')
    await actions.getByRole('button', { name: 'Mark as read', exact: true }).click()
    await expect(link.getByAltText('Unread')).toHaveCount(0)
    await actions.getByRole('button', { name: 'Close' }).click()
    await expect(menu).toBeFocused()
    fixture.notify('thread/name/updated', { threadId: id, threadName: 'Updated running thread' })
    await expect(link).toHaveAttribute('title', 'Updated running thread')
    await expect(menu).toHaveAccessibleDescription('Updated running thread')
    await expect(menu).toBeFocused()
    expect(await running.evaluate((image, saved) => saved.check(image), loader)).toEqual({ same: true, removals: [] })
    await loader.dispose()
  })
}

test('defaults to Directories, restores the selected view on reload and opens threads in all three views', { tag: ['@threads', '@persistence'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.populateSidebarViews()
  await page.goto('/')
  const listOptions = page.locator('#history-options summary')
  await listOptions.click()
  const view = page.getByRole('radiogroup', { name: 'Sidebar view' })
  const rows = page.locator('#threads .thread-title')
  const threads = page.locator('#threads')
  const title = page.locator('main #title')
  const sort = page.getByLabel('Thread sort order', { exact: true })
  const cwdOrder = page.getByLabel('Working directory sort order')
  const groups = threads.locator('.cwd-group h3')
  const pinned = threads.locator('[data-thread-id=pinned-sidebar]')
  const middleRow = threads.locator('[data-thread-id=delta]')
  const middle = middleRow.locator('.thread-details small')
  const middleIcons = middleRow.getByRole('img')
  const aardvark = threads.locator('[data-thread-id=beta]')

  const directories = view.getByRole('radio', { name: 'Directories', exact: true })
  const projects = view.getByRole('radio', { name: 'Projects', exact: true })
  await expect(view.locator('label')).toHaveText(['Directories', 'Threads', 'Projects'])
  await expect(view.locator('input[checked]')).toHaveValue('cwd')
  await expect(directories).toBeChecked()
  await expect(groups).toHaveText(['repo /workspace/a/repo', 'repo /workspace/b/repo'])
  await projects.check()
  await page.reload()
  await listOptions.click()
  await expect(projects).toBeChecked()
  await expect(pinned).toHaveCount(1)
  await page.getByRole('region', { name: 'Project A' }).locator('[data-thread-id=alpha]').click()
  await expect(title).toHaveText('Alpha')
  await page.getByRole('region', { name: 'Project B' }).getByRole('button', { name: 'Load project threads' }).click()
  await expect(rows).toHaveText(['Pinned conversation', 'Alpha', 'Middle', 'Member', 'Aardvark'])
  fixture.notify('thread/status/changed', { threadId: 'delta', status: { type: 'active', activeFlags: [] } })
  await expect(middle).toHaveText(['/workspace/a/repo', 'fixture-provider'])
  await expect(middleIcons.nth(0)).toHaveAccessibleName('Unread')
  await expect(middleIcons.nth(1)).toHaveAccessibleName('Running')

  await listOptions.click()
  await view.getByRole('radio', { name: 'Threads' }).check()
  await expect(sort).toHaveValue('updated-desc')
  await sort.selectOption({ label: 'Title A–Z' })
  await expect(rows).toHaveText(['Pinned conversation', 'Aardvark', 'Alpha', 'Member', 'Middle'])
  await expect(middle).toHaveText(['/workspace/a/repo', 'fixture-provider', 'Project A'])
  await expect(middleIcons.nth(0)).toHaveAccessibleName('Unread')
  await expect(middleIcons.nth(1)).toHaveAccessibleName('Running')
  await threads.locator('[data-thread-id=project-member]').click()
  await expect(title).toHaveText('Member')
  await expect(page.getByRole('button', { name: 'More threads', exact: true })).toBeHidden()
  await expect(rows).toHaveText(['Pinned conversation', 'Aardvark', 'Alpha', 'Member', 'Middle'])

  await listOptions.click()
  await directories.check()
  await expect(sort).toHaveValue('title-asc')
  await expect(groups).toHaveText(['repo /workspace/a/repo', 'repo /workspace/b/repo'])
  const layout = page.locator('.layout')
  await layout.evaluate(node => { node.style.setProperty('--sidebar-width', '120px') })
  for (const path of ['/workspace/a/repo', '/workspace/b/repo']) {
    const heading = threads.getByRole('link', { name: `repo ${path}`, exact: true })
    await expect(heading).toHaveAttribute('title', path)
    await expect(heading.locator('.cwd-name')).toHaveCSS('font-weight', '700')
    await expect(heading.locator('.cwd-path')).toHaveCSS('font-weight', '400')
    const suffix = heading.locator('.cwd-path')
    await expect(suffix).toHaveCSS('white-space', 'nowrap')
    await expect(suffix).toHaveCSS('text-overflow', 'ellipsis')
    expect(await heading.evaluate(node => {
      const [name, path] = [...node.children].map(child => child.getBoundingClientRect())
      return name.right <= path.left && path.top < name.bottom
    })).toBe(true)
    expect(await suffix.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    await heading.evaluate(node => { node.style.width = '12px' })
    expect(await heading.locator('.cwd-name').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    await heading.evaluate(node => { node.style.removeProperty('width') })
  }
  await layout.evaluate(node => { node.style.removeProperty('--sidebar-width') })
  await expect(pinned).toHaveCount(1)
  await expect(pinned.locator('.thread-details small')).toHaveText(['/workspace/a/repo', 'fixture-provider', 'Project A'])
  await expect(threads.locator('.cwd-group [data-thread-id=pinned-sidebar]')).toHaveCount(0)
  await expect(middle).toHaveText(['Project A'])
  await expect(middleIcons.nth(0)).toHaveAccessibleName('Unread')
  await expect(middleIcons.nth(1)).toHaveAccessibleName('Running')
  const b = threads.getByRole('region', { name: '/workspace/b/repo' })
  await expect(b.locator('h3')).toBeVisible()
  await expect(b.locator('[data-thread-id=beta]')).toBeVisible()
  await expect(aardvark.locator('.thread-details')).toHaveCount(0)
  await b.locator('[data-thread-id=beta]').click()
  await expect(title).toHaveText('Aardvark')

  await listOptions.click()
  await cwdOrder.selectOption('path-desc')
  await expect(groups).toHaveText(['repo /workspace/b/repo', 'repo /workspace/a/repo'])
  await sort.selectOption('title-desc')
  await expect(threads.getByRole('region', { name: '/workspace/a/repo' }).locator('.thread-title'))
    .toHaveText(['Middle', 'Member', 'Alpha'])
  await page.reload()
  await listOptions.click()
  await expect(directories).toBeChecked()
  await expect(cwdOrder).toHaveValue('path-desc')
  await expect(sort).toHaveValue('title-desc')

  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  await page.getByRole('button', { name: 'Archived conversations', exact: true }).click()
  await expect(threads.locator('[data-thread-id=gamma] .thread-details small')).toHaveText(['/workspace/gamma', 'fixture-provider'])
  await page.getByRole('button', { name: 'Back to threads', exact: true }).click()
  const search = page.getByRole('searchbox', { name: 'Search threads' })
  await search.fill('Aardvark')
  await expect(aardvark.locator('.thread-details small')).toHaveText(['/workspace/b/repo', 'fixture-provider'])
  await search.clear()
  await expect(groups).toHaveText(['repo /workspace/b/repo', 'repo /workspace/a/repo'])
  await expect(aardvark.locator('.thread-details')).toHaveCount(0)
})

test('limits fetched threads per group in Directories and resets expansion for a new destination or reload', { tag: ['@threads', '@connection', '@persistence'] }, async ({ page, baseURL }) => {
  const endpoint = new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href
  const alternate = 'wss://folder-limits.example.test/codex/ws'
  const fixture = await installFixture(page, endpoint, false, true)
  fixture.populateFolderLists()
  const remote = await installFixture(page, alternate, false, true)
  remote.populateFolderLists()
  await page.goto('/')

  const threads = page.locator('#threads')
  const options = page.locator('#history-options summary')
  const selectView = async (name: string) => {
    const radio = page.getByRole('radio', { name, exact: true })
    if (!(await radio.isVisible())) await options.click()
    await radio.check()
  }
  const folderA = threads.getByRole('region', { name: '/workspace/a/repo' })
  const folderB = threads.getByRole('region', { name: '/workspace/b/repo' })
  const unknown = threads.getByRole('region', { name: 'Working directory unavailable' })
  const expand = (folder: Locator) => folder.getByRole('button', { name: 'Show more threads', exact: true })
  const titles = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `Fixture ${prefix} ${i + 1}`)
  const rows = (folder: Locator) => folder.locator('.thread-title')

  await expect(rows(folderA)).toHaveText(titles('A', 5))
  await expectThreadPageButton(expand(folderA), 'Show more threads')
  await expect(rows(folderB)).toHaveText(titles('B', 5))
  await expect(expand(folderB)).toHaveCount(0)
  await expect(rows(unknown)).toHaveText(titles('Unknown', 5))
  await expect(expand(unknown)).toBeVisible()
  await expect(rows(threads).filter({ hasText: /^Fixture Pinned / })).toHaveCount(6)

  await expand(folderA).focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(expand(folderA)).toBeFocused()
  await expect(expand(folderA)).toHaveCSS('outline-style', 'solid')
  await page.keyboard.press('Enter')
  await expect(rows(folderA)).toHaveText(titles('A', 10))
  await expect(folderA.locator('[data-thread-id=folder-A-6]')).toBeFocused()
  await expect(rows(folderB)).toHaveText(titles('B', 5))
  await expect(rows(unknown)).toHaveText(titles('Unknown', 5))
  expect(fixture.frames.some(frame => frame.params?.cursor === 'folder-tail')).toBe(false)

  await selectView('Threads')
  await expect(rows(threads).filter({ hasText: /^Fixture A \d+$/ })).toHaveCount(12)
  await expect(threads.getByRole('button', { name: 'Show more threads', exact: true })).toHaveCount(0)
  await selectView('Directories')
  await expect(rows(folderA)).toHaveText(titles('A', 10))

  const release = fixture.holdThreadPage(params => params.cursor === 'folder-tail')
  const more = page.getByRole('button', { name: 'More threads', exact: true })
  await expectThreadPageButton(more, 'More threads', true)
  await more.click()
  const loading = page.getByRole('button', { name: 'Loading threads…', exact: true })
  await expect(loading).toBeDisabled()
  await expectThreadPageButton(loading, 'Loading threads…', true)
  release()
  await expect(expand(folderB)).toBeVisible()
  await expect(rows(folderB)).toHaveText(titles('B', 5))
  await expect(rows(folderA)).toHaveText(titles('A', 10))
  await expand(folderA).press('Space')
  await expect(rows(folderA)).toHaveText(titles('A', 12))
  await expect(folderA.locator('[data-thread-id=folder-A-11]')).toBeFocused()
  await expect(expand(folderA)).toHaveCount(0)
  await expand(folderB).click()
  await expect(rows(folderB)).toHaveText(titles('B', 6))
  await expect(expand(folderB)).toHaveCount(0)
  await expand(unknown).press('Enter')
  await expect(rows(unknown)).toHaveText(titles('Unknown', 6))
  await expect(unknown.locator('[data-thread-id=folder-Unknown-6]')).toBeFocused()
  await expect(expand(unknown)).toHaveCount(0)

  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  const search = page.getByRole('searchbox', { name: 'Search threads' })
  await search.fill('Fixture A ')
  await expect(rows(threads)).toHaveText(titles('A', 12))
  await search.clear()
  await page.getByRole('button', { name: 'Archived conversations', exact: true }).click()
  await expect(rows(threads).filter({ hasText: /^Fixture Archived / })).toHaveCount(6)
  await page.getByRole('button', { name: 'Back to threads', exact: true }).click()
  await expect(rows(folderA)).toHaveText(titles('A', 12))

  const connect = async (url: string, destination: typeof fixture) => {
    const connections = destination.sockets.length
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    await page.getByLabel('WebSocket URL').fill(url)
    await page.getByRole('button', { name: 'Save and Connect' }).click()
    await expect.poll(() => destination.sockets.length).toBe(connections + 1)
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  }
  await connect(alternate, remote)
  await expect(rows(folderA)).toHaveText(titles('A', 5))
  await connect(endpoint, fixture)
  await expect(rows(folderA)).toHaveText(titles('A', 5))
  await expand(folderA).press('Enter')
  await expect(rows(folderA)).toHaveText(titles('A', 10))
  await page.reload()
  await expect(rows(folderA)).toHaveText(titles('A', 5))
  await expect(expand(folderB)).toHaveCount(0)
})

test('creates forks directly from the latest and earlier turn icons by keyboard', { tag: ['@fork', '@history', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks()
  await page.goto('/#/thread/alpha')
  const latest = page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
  const turn = page.locator('[data-turn-id=middle]').getByRole('button', { name: 'Fork', exact: true })
  for (const [button, key, destination] of [[latest, 'Enter', 'fork-1'], [turn, 'Space', 'fork-2']] as const) {
    await expect(button).toBeVisible()
    await expect(button).toHaveText('')
    await expect(button).toHaveAttribute('title', 'Fork')
    await expect(button).toHaveAttribute('aria-label', 'Fork')
    await expect(button).not.toHaveAttribute('aria-haspopup', 'dialog')
    const icon = button.locator('.ui-icon[aria-hidden=true]')
    await expect(icon).toBeVisible()
    await expect(icon).toHaveCSS('mask-image', iconPath('git-fork'))
    expect(await page.request.get(await maskIconUrl(icon))).toBeOK()
    await button.press(key)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`#/thread/${destination}$`))
    await (await relatedThreadLink(page, 'Source conversation')).click()
    await expect(page).toHaveURL(/#\/thread\/alpha$/)
  }
  expect(fixture.frames.filter(frame => frame.method === 'thread/fork').map(frame => frame.params?.lastTurnId))
    .toEqual(['later', 'middle'])
})

test('does not fork the destination on the second click of a fast fork', { tag: ['@fork', '@threads', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks()
  const fork = page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
  const sources = () => fixture.frames.filter(frame => frame.method === 'thread/fork').map(frame => frame.params?.threadId)
  await page.goto('/#/thread/alpha')
  await fork.dblclick({ delay: 110 })
  await expect(fork).toBeVisible()
  expect(sources()).toEqual(['alpha'])
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)

  // Start a separate click sequence after moving focus away from Fork.
  await page.locator('#title').click()
  await fork.click()
  await expect(page).toHaveURL(/#\/thread\/fork-2$/)
  expect(sources()).toEqual(['alpha', 'fork-1'])
})

test('forks history through the latest turn into its project and preserves back, forward, reload, and source composer preferences', { tag: ['@fork', '@threads', '@history', '@composer', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks()
  await page.goto('/#/thread/alpha')
  await selectProjectsView(page)
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Source draft')
  const settings = page.getByRole('button', { name: 'Execution settings' })
  await page.getByLabel('Attachments', { exact: true }).click()
  await settings.click()
  const modelSelect = page.locator('#composer-dialog').getByLabel('Model', { exact: true })
  await modelSelect.selectOption(otherModel.id)
  await page.keyboard.press('Escape')

  const fork = page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
  await expect(fork).toBeVisible()
  await fork.evaluate((button: HTMLButtonElement) => {
    button.click()
    button.click()
  })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)
  const heading = page.locator('#title')
  const forkRow = page.getByRole('region', { name: 'Project A' }).locator('[data-thread-id=fork-1] .thread-title')
  await expect(heading).toHaveText('Fork: Alpha')
  await expect(forkRow).toHaveText('Fork: Alpha')
  await expect(page.locator('#fork-feedback')).toBeHidden()
  await expect(page.getByRole('region', { name: 'Fork notification' })).toHaveCount(0)
  await expect(page.locator('#sidebar [id^=fork-]')).toHaveCount(0)
  await expect(page.getByText('Later answer', { exact: true })).toBeVisible()
  await expect(page.getByText('First answer', { exact: true })).toBeVisible()
  await expect(page.locator('#conversation-project')).toHaveText('Project A')
  await expect(draft).toHaveValue('')
  await expect((await relatedThreadLink(page, 'Source conversation'))).toHaveAttribute('href', '#/thread/alpha')
  await page.getByLabel('Attachments', { exact: true }).click()
  await settings.click()
  await expect(modelSelect).not.toHaveValue(otherModel.id)
  await page.keyboard.press('Escape')

  await page.goBack()
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await expect(heading).toHaveText('Alpha')
  await expect(draft).toHaveValue('Source draft')
  await page.getByLabel('Attachments', { exact: true }).click()
  await settings.click()
  await expect(modelSelect).toHaveValue(otherModel.id)
  await page.keyboard.press('Escape')
  await page.goForward()
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)
  await page.reload()
  await expect(page.getByText('Later answer', { exact: true })).toBeVisible()
  await expect(heading).toHaveText('Fork: Alpha')
  await expect(forkRow).toHaveText('Fork: Alpha')
  await expect(page.locator('[data-thread-id=alpha] .thread-title')).toHaveText('Alpha')
  await expect(draft).toHaveValue('')
  expect(fixture.frames.filter(frame => frame.method === 'thread/fork').map(frame => frame.params)).toEqual([
    { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'later' },
  ])
  expect(fixture.frames.some(frame => frame.method === 'turn/start')).toBe(false)
  expect(fixture.frames.filter(frame => frame.method === 'thread/name/set').map(frame => frame.params)).toEqual([
    { threadId: 'fork-1', name: 'Fork: Alpha' },
  ])
})

for (const titleSave of ['saved', 'rejected'] as const) {
  test(`keeps a normal fork silent after navigation when its delayed title save is ${titleSave}`, { tag: ['@fork', '@threads', '@protocol'] }, async ({ page }) => {
    const fixture = await installFixture(page, '**/codex/ws', false, true, true)
    fixture.enableForks()
    fixture.deferForkTitle()
    await page.goto('/#/thread/alpha')
    await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
    await expect(page).toHaveURL(/#\/thread\/fork-1$/)

    const expectQuiet = async () => {
      await expect(page.locator('#fork-feedback')).toBeHidden()
      await expect(page.getByRole('region', { name: 'Fork notification' })).toHaveCount(0)
    }
    await expect.poll(() => fixture.frames.some(frame => frame.method === 'thread/name/set')).toBe(true)
    await expectQuiet()

    await page.locator('[data-thread-id=beta]').click()
    await expect(page).toHaveURL(/#\/thread\/beta$/)
    await expect(page.locator('#title')).toHaveText('Beta')
    await expectQuiet()

    fixture.finishForkTitle(titleSave)
    fixture.notify('thread/name/updated', { threadId: 'beta', threadName: 'Renamed Beta' })
    await expect(page.locator('#title')).toHaveText('Renamed Beta')
    await expectQuiet()

    await page.locator('[data-thread-id=fork-1]').click()
    await expect(page).toHaveURL(/#\/thread\/fork-1$/)
    await expect(page.locator('#title')).toHaveText(titleSave === 'rejected' ? 'Conversation fork-1' : 'Fork: Alpha')
    await expectQuiet()
  })
}

test('persists the same next generation for sibling forks from a selected turn', { tag: ['@fork', '@history', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks()
  await page.goto('/#/thread/alpha')
  const heading = page.locator('#title')
  await expect(heading).toHaveText('Alpha')
  fixture.setForkSourceTitle('Fork[9]: Design Notes')
  const fork = page.locator('[data-turn-id=middle]').getByRole('button', { name: 'Fork', exact: true })
  for (const id of ['fork-1', 'fork-2']) {
    await fork.click()
    await expect(page).toHaveURL(new RegExp(`#/thread/${id}$`))
    await expect(heading).toHaveText('Fork[10]: Design Notes')
    if (id === 'fork-1') {
      await (await relatedThreadLink(page, 'Source conversation')).click()
      await expect(page).toHaveURL(/#\/thread\/alpha$/)
      await expect(heading).toHaveText('Fork[9]: Design Notes')
    }
  }
  await page.reload()
  await expect(heading).toHaveText('Fork[10]: Design Notes')
  for (const id of ['fork-1', 'fork-2']) {
    await expect(page.locator(`[data-thread-id=${id}] .thread-title`)).toHaveText('Fork[10]: Design Notes')
  }
  await expect(page.locator('[data-thread-id=alpha] .thread-title')).toHaveText('Fork[9]: Design Notes')
  expect(fixture.frames.filter(frame => frame.method === 'thread/fork').map(frame => frame.params?.lastTurnId))
    .toEqual(['middle', 'middle'])
  expect(fixture.frames.filter(frame => frame.method === 'thread/name/set').map(frame => frame.params)).toEqual([
    { threadId: 'fork-1', name: 'Fork[10]: Design Notes' },
    { threadId: 'fork-2', name: 'Fork[10]: Design Notes' },
  ])
})

for (const failure of ['rejected', 'malformed'] as const) {
  test(`opens the confirmed fork when its title save is ${failure}`, { tag: ['@fork', '@protocol'] }, async ({ page }) => {
    await page.clock.install()
    const fixture = await installFixture(page, '**/codex/ws', false, true, true)
    fixture.enableForks()
    fixture.deferForkTitle()
    await page.goto('/#/thread/alpha')
    await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
    await expect(page).toHaveURL(/#\/thread\/fork-1$/)
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled()
    const feedback = page.locator('main #fork-feedback')
    await expect(feedback).toBeHidden()
    await expect.poll(() => fixture.frames.filter(frame => frame.method === 'thread/name/set').length).toBe(1)
    fixture.finishForkTitle(failure)
    await expect(feedback).toContainText(failure === 'rejected'
      ? 'App Server rejected the fork title save.' : 'Could not confirm that the fork title was saved.')
    await page.clock.fastForward(10_001)
    await expect(feedback).toBeVisible()
    await expect(page.getByRole('region', { name: 'Fork notification' })).toHaveCount(0)
    await page.reload()
    await expect(page.locator('#title')).toHaveText('Conversation fork-1')
    await expect(page.getByText('Later answer', { exact: true })).toBeVisible()
    await expect(page.locator('[data-thread-id=alpha] .thread-title')).toHaveText('Alpha')
    expect(fixture.frames.filter(frame => frame.method === 'thread/fork')).toHaveLength(1)
    expect(fixture.frames.filter(frame => frame.method === 'thread/name/set')).toHaveLength(1)
  })
}

test('enables the Plan toggle after retrying a fork’s saved history', { tag: ['@fork', '@history', '@providers', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks()
  fixture.failFirstForkItems()
  await page.goto('/#/thread/alpha')
  const fork = page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
  await fork.click()
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)
  const retry = page.getByRole('button', { name: 'Retry saved items' })
  await expect(retry).toBeVisible()
  const tools = page.getByLabel('Attachments', { exact: true })
  await tools.click()
  const plan = page.getByRole('button', { name: 'Plan mode', exact: true })
  await expect(plan).toBeDisabled()
  await tools.click()
  await retry.click()
  await expect(retry).toBeHidden()
  await tools.click()
  await expect(plan).toBeEnabled()
})

test('preserves question and response DOM order through partial completion on mobile', { tag: ['@approvals-subagents', '@history', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks()
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Middle answer')).toBeVisible()

  const base = { threadId: 'alpha', turnId: 'partial-completion' }
  const question = { id: 'question', type: 'userMessage', content: [{ type: 'text', text: 'Question' }] }
  const intermediate = { ...agent('Intermediate Response'), id: 'intermediate', phase: 'commentary' }
  const answer = { ...agent('Final Answer'), phase: 'final_answer' }
  fixture.notify('turn/started', { ...base, turn: turn(base.turnId, 'inProgress') })
  for (const item of [question, intermediate]) fixture.notify('item/completed', { ...base, item })
  fixture.notify('item/agentMessage/delta', { ...base, itemId: answer.id, delta: answer.text })

  const timeline = page.locator('[data-turn-id=partial-completion]')
  const messages = timeline.locator('.turn-items > :is([data-type=userMessage], [data-type=agentMessage]) .markdown')
  const order = ['Question', 'Intermediate Response', 'Final Answer']
  await expect(timeline).toHaveAttribute('data-status', 'inProgress')
  await expect(messages).toHaveText(order)

  const complete = (items: object[]) => fixture.notify('turn/completed', {
    ...base, turn: { ...turn(base.turnId, 'completed', items), itemsView: 'full' },
  })
  await expect(timeline.getByRole('button', { name: 'Fork' })).toHaveCount(0)
  complete([answer])
  await expect(timeline).toHaveAttribute('data-status', 'completed')
  await expect(messages).toHaveText(order)
  const fork = timeline.getByRole('button', { name: 'Fork' })
  await expect(fork).toBeVisible()

  complete([question, intermediate, answer])
  await expect(fork).toBeVisible()
  await expect(messages).toHaveText(order)
})

for (const [width, pending] of [[1280, 'running'], [1280, 'approval'], [360, 'question']] as const) {
  test(`forks a plan-only turn at ${width}px while the source is ${pending}`, { tag: ['@fork', '@history', '@approvals-subagents', '@protocol', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 750 })
    const fixture = await installFixture(page, '**/codex/ws', false, true, true)
    fixture.enableForks('normal', true)
    await page.goto('/#/thread/alpha')
    const action = (id: string) => page.locator(`[data-turn-id=${id}] > .turn-footer`)
      .getByRole('button', { name: 'Fork' })
    await expect(action('plan-only')).toBeVisible()
    await expect(action('later')).toBeVisible()
    const operations = page.locator('[data-turn-id=tools-only] .operation-group')
    await expect(operations.locator('summary').first()).toHaveText('2 operations')
    await expect(operations).not.toHaveAttribute('open')
    await expect(action('tools-only')).toBeVisible()
    await expect(action('empty-failed')).toBeVisible()
    await expect(action('empty-interrupted')).toBeVisible()
    const live = { threadId: 'alpha', turnId: 'live' }
    fixture.setForkSourceActive(pending === 'approval' ? ['waitingOnApproval']
      : pending === 'question' ? ['waitingOnUserInput'] : [])
    fixture.notify('turn/started', { threadId: live.threadId, turn: turn(live.turnId, 'inProgress') })
    if (pending === 'approval') fixture.request('pending-approval', 'item/commandExecution/requestApproval', {
      ...live, itemId: 'cmd', command: 'echo pending approval',
    })
    if (pending === 'question') fixture.request('pending-question', 'item/tool/requestUserInput', {
      ...live, itemId: 'question', isBlocking: true,
      questions: [{ id: 'q', header: 'Choice', question: 'Still waiting?', options: null, isOther: false, isSecret: false }],
    })
    await expect(page.locator('[data-turn-id=live]')).toHaveAttribute('data-status', 'inProgress')
    await expect(action('live')).toHaveCount(0)
    await expect(page.locator('#fork-thread')).toHaveCount(0)
    if (pending !== 'running') {
      const requestDialog = page.locator(pending === 'approval' ? '#approval-dialog' : '#user-input-dialog')
      await requestDialog.getByRole('button', { name: 'Close' }).click()
    }
    await action('plan-only').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page).toHaveURL(/#\/thread\/fork-1$/)
    await expect(page.getByText('A plan to keep')).toBeVisible()
    await expect(page.getByText('First answer')).toBeVisible()
    await expect(page.getByText('Later answer')).toHaveCount(0)
    await expect(page.locator('[data-turn-id=live]')).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)

    await (await relatedThreadLink(page, 'Source conversation')).click()
    await expect(page).toHaveURL(/#\/thread\/alpha$/)
    await expect(page.getByText('Later answer')).toBeVisible()
    await expect(page.locator('[data-turn-id=live]')).toHaveAttribute('data-status', 'inProgress')
    if (pending === 'approval') {
      await expect(page.getByRole('region', { name: 'Pending approvals' })).toContainText('echo pending approval')
    }
    if (pending === 'question') {
      await expect(page.getByRole('dialog', { name: 'Pending questions' })).toContainText('Still waiting?')
    }
    if (pending === 'running') {
      const item = agent('Source finished')
      fixture.notify('turn/completed', { threadId: live.threadId, turn: turn(live.turnId, 'completed', [item]) })
      await expect(page.getByText('Source finished')).toBeVisible()
    }
    expect(fixture.frames.filter(frame => frame.method === 'thread/fork').map(frame => frame.params?.lastTurnId)).toEqual(['plan-only'])
    expect(fixture.frames.some(frame => ['turn/start', 'turn/interrupt'].includes(frame.method))).toBe(false)
    expect(fixture.responses.size).toBe(0)
  })
}

test('keeps the destination accessible when navigation changes during a pending fork', { tag: ['@fork', '@threads', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 })
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks('defer')
  await page.goto('/#/thread/alpha')
  await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Creating conversation fork…').filter({ visible: true })).toBeVisible()
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await page.locator('[data-thread-id=beta]').click()
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  await expect(page.locator('#fork-feedback')).toBeHidden()
  fixture.releaseFork()
  const toast = page.getByRole('region', { name: 'Fork notification' })
  await expect(toast).toHaveCount(1)
  await expect(toast).toContainText('Fork created from "Alpha".')
  const open = toast.getByRole('link', { name: 'Open fork' })
  await expect(open).toBeVisible()
  await expect(open).toHaveAttribute('href', '#/thread/fork-1')
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  await open.click()
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)
  await expect(page.getByText('Middle answer', { exact: true })).toBeVisible()
  await expect(page.locator('#title')).toHaveText('Fork: Alpha')
  await expect(page.locator('#fork-feedback')).toBeHidden()
  await expect(toast).toHaveCount(0)
  expect(fixture.frames.filter(frame => frame.method === 'thread/fork')).toHaveLength(1)
})

test('overlays the current conversation and pauses the fork toast for hover and keyboard focus', { tag: ['@fork', '@threads', '@composer'] }, async ({ page }) => {
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 1_000)
  await page.emulateMedia({ colorScheme: 'dark' })
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks('defer')
  fixture.deferForkTitle()
  await page.goto('/#/thread/alpha')
  await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
  await expect.poll(() => fixture.frames.some(frame => frame.method === 'thread/fork')).toBe(true)
  await page.locator('[data-thread-id=beta]').click()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Keep the Beta draft')
  const history = page.getByLabel('Conversation history', { exact: true })
  const draftBox = await draft.boundingBox()
  const historyBox = await history.boundingBox()
  fixture.releaseFork()

  const main = page.getByRole('main')
  const toast = main.getByRole('region', { name: 'Fork notification' })
  await expect(toast).toHaveCount(1)
  await expect(toast).toContainText('Fork created from "Alpha".')
  await expect(toast).toHaveCSS('background-color', 'rgb(33, 33, 33)')
  const box = (await toast.boundingBox())!
  const mainBox = (await main.boundingBox())!
  expect(box.x + box.width / 2).toBeCloseTo(mainBox.x + mainBox.width / 2, 0)
  expect(box.y - mainBox.y).toBeLessThan(16)
  expect(await draft.boundingBox()).toEqual(draftBox)
  expect(await history.boundingBox()).toEqual(historyBox)
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Keep the Beta draft')

  const open = toast.getByRole('link', { name: 'Open fork' })
  const close = toast.getByRole('button', { name: 'Dismiss fork notification' })
  await page.clock.fastForward(4_000)
  await toast.hover()
  await page.clock.fastForward(7_000)
  await expect(toast).toBeVisible()
  await open.focus()
  await page.keyboard.press('Tab')
  await expect(close).toBeFocused()
  await page.mouse.move(5, 5)
  await page.clock.fastForward(7_000)
  await expect(toast).toBeVisible()
  await draft.focus()
  await page.clock.fastForward(5_999)
  await expect(toast).toBeVisible()
  await page.clock.fastForward(1)
  await expect(toast).toHaveCount(0)
  await expect(draft).toBeFocused()

  fixture.finishForkTitle('saved')
  await expect(page.locator('[data-thread-id=fork-1] .thread-title')).toHaveText('Fork: Alpha')
  await expect(toast).toHaveCount(0)
  await expect(page.locator('#fork-feedback')).toBeHidden()
})

test('dismisses a fork toast on screen changes and isolates a newer toast from its timer and title reply', { tag: ['@fork', '@threads', '@protocol'] }, async ({ page }) => {
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 1_000)
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks('defer')
  fixture.deferForkTitle()
  await page.goto('/#/thread/alpha')
  const startFork = page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
  const toast = page.getByRole('region', { name: 'Fork notification' })
  const open = toast.getByRole('link', { name: 'Open fork' })
  const forks = () => fixture.frames.filter(frame => frame.method === 'thread/fork')
  for (const number of [1, 2]) {
    await startFork.click()
    await expect.poll(() => forks().length).toBe(number)
    await page.locator('[data-thread-id=beta]').click()
    fixture.releaseFork()
    await expect(open).toHaveAttribute('href', `#/thread/fork-${number}`)
    if (number === 1) {
      await page.clock.fastForward(4_000)
      await page.locator('[data-thread-id=alpha]').click()
      await expect(toast).toHaveCount(0)
    }
  }
  await page.clock.fastForward(6_001)
  fixture.finishForkTitle('rejected', 'fork-1')
  fixture.notify('thread/name/updated', { threadId: 'beta', threadName: 'Renamed Beta' })
  await expect(page.locator('#title')).toHaveText('Renamed Beta')
  await expect(open).toHaveAttribute('href', '#/thread/fork-2')
  await expect(page.locator('#fork-feedback')).toBeHidden()

  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Draft after the second fork')
  await open.focus()
  await page.keyboard.press('Tab')
  const close = toast.getByRole('button', { name: 'Dismiss fork notification' })
  await expect(close).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(toast).toHaveCount(0)
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Draft after the second fork')
  fixture.finishForkTitle('rejected', 'fork-2')
  fixture.notify('thread/name/updated', { threadId: 'beta', threadName: 'Updated Beta' })
  await expect(page.locator('#title')).toHaveText('Updated Beta')
  await expect(toast).toHaveCount(0)
  await expect(page.locator('#fork-feedback')).toBeHidden()
})

test('dismisses the fork toast when changing the connection destination', { tag: ['@fork', '@connection'] }, async ({ page }) => {
  const endpoint = 'wss://fork-other.example.test/codex/ws'
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  await installFixture(page, endpoint, true)
  fixture.enableForks('defer')
  await page.goto('/#/thread/alpha')
  await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
  await expect.poll(() => fixture.frames.some(frame => frame.method === 'thread/fork')).toBe(true)
  await page.locator('[data-thread-id=beta]').click()
  fixture.releaseFork()
  const toast = page.getByRole('region', { name: 'Fork notification' })
  await expect(toast).toBeVisible()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await page.getByLabel('WebSocket URL').fill(endpoint)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.getByRole('link', { name: /Remote Alpha/ })).toBeVisible()
  await expect(toast).toHaveCount(0)
})

for (const { overrides, message } of [
  { overrides: { modelProvider: 'other-provider' }, message: 'different provider' },
  { overrides: { projectId: 'project-b' }, message: 'different project assignment' },
  { overrides: { cwd: '/workspace/elsewhere' }, message: 'different working directory' },
]) {
  test(`keeps the fork warning for a ${message}`, { tag: ['@fork', '@protocol'] }, async ({ page }) => {
    await page.clock.install()
    const fixture = await installFixture(page, '**/codex/ws', false, true, true)
    fixture.enableForks()
    fixture.setForkDestination(overrides)
    await page.goto('/#/thread/alpha')
    await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
    const warning = page.locator('#fork-feedback')
    await expect(warning).toContainText(message)
    if (overrides.modelProvider) {
      await expect(page).toHaveURL(/#\/thread\/alpha$/)
      await expect(warning.getByRole('link', { name: 'Open fork' })).toHaveAttribute('href', '#/thread/fork-1')
    } else await expect(page).toHaveURL(/#\/thread\/fork-1$/)
    await expect(page.locator('[data-thread-id=fork-1] .thread-title')).toHaveText('Fork: Alpha')
    await page.clock.fastForward(10_001)
    await expect(warning).toBeVisible()
    await expect(page.getByRole('region', { name: 'Fork notification' })).toHaveCount(0)
  })
}

test('warns again after reload and retries only the selected turn after Fork again', { tag: ['@fork', '@history', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks('uncertain')
  const forks = () => fixture.frames.filter(frame => frame.method === 'thread/fork')
  const retry = page.getByRole('main').getByRole('button', { name: 'Fork again', exact: true })
  await page.goto('/#/thread/alpha')
  await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
  const warning = page.getByRole('main').getByText('App Server may have created the fork.', { exact: false })
  await expect(warning).toBeVisible()
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await expect(page.locator('[data-thread-id=fork-1]')).toHaveCount(1)
  await page.reload()
  const turnFork = page.locator('[data-turn-id=middle]').getByRole('button', { name: 'Fork', exact: true })
  await expect(turnFork).toBeVisible()
  await expect(retry).toBeHidden()
  expect(forks()).toHaveLength(1)
  await turnFork.click()
  await expect(warning).toBeVisible()
  await expect(retry).toBeVisible()
  await turnFork.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(forks()).toHaveLength(1)

  fixture.enableForks()
  await retry.evaluate((button: HTMLButtonElement) => {
    button.click()
    button.click()
  })
  await expect(page).toHaveURL(/#\/thread\/fork-2$/)
  await expect(page.getByText('Middle answer', { exact: true })).toBeVisible()
  await expect(page.getByText('Later answer', { exact: true })).toHaveCount(0)
  expect(forks().map(frame => frame.params)).toEqual([
    { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'later' },
    { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'middle' },
  ])
})

test('blocks a fork when its browser storage marker cannot be saved and recovers after reload', { tag: ['@fork', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks()
  const fork = page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
  const forks = () => fixture.frames.filter(frame => frame.method === 'thread/fork')
  await page.goto('/#/thread/alpha')
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === 'codex-webui.v2.fork-unconfirmed.alpha') {
        throw new DOMException('Fixture storage failure', 'QuotaExceededError')
      }
      setItem.call(this, key, value)
    }
  })
  await fork.click()
  await expect(page.locator('main #fork-feedback')).toContainText('Could not record fork status in browser storage.')
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  expect(forks()).toHaveLength(0)

  await page.reload()
  await fork.click()
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)
  expect(forks().map(frame => frame.params)).toEqual([
    { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'later' },
  ])
})

test('checks another tab’s unconfirmed fork before submitting from an already used tab', { tag: ['@fork', '@persistence', '@protocol'] }, async ({ page, context }) => {
  const first = await installFixture(page, '**/codex/ws', false, true, true)
  first.enableForks()
  await page.goto('/#/thread/alpha')
  await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)
  await (await relatedThreadLink(page, 'Source conversation')).click()
  await expect(page).toHaveURL(/#\/thread\/alpha$/)

  const other = await context.newPage()
  const second = await installFixture(other, '**/codex/ws', false, true, true)
  second.enableForks('uncertain')
  await other.goto('/#/thread/alpha')
  await other.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
  const warning = 'App Server may have created the fork.'
  await expect(other.locator('main #fork-feedback')).toContainText(warning)

  const turnFork = page.locator('[data-turn-id=middle]').getByRole('button', { name: 'Fork', exact: true })
  await turnFork.click()
  await expect(page.locator('main #fork-feedback')).toContainText(warning)
  const retry = page.getByRole('button', { name: 'Fork again', exact: true })
  await expect(retry).toBeVisible()
  const forks = (fixture: typeof first) => fixture.frames.filter(frame => frame.method === 'thread/fork')
  expect(forks(first)).toHaveLength(1)
  expect(forks(second)).toHaveLength(1)

  await retry.click()
  await expect(page).toHaveURL(/#\/thread\/fork-2$/)
  expect(forks(first).map(frame => frame.params)).toEqual([
    { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'later' },
    { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'middle' },
  ])
  expect(forks(second)).toHaveLength(1)
})

for (const outcome of ['saved', 'rejected'] as const) {
  test(`retains an overlapping fork warning after the earlier attempt is ${outcome}`, { tag: ['@fork', '@persistence', '@protocol'] }, async ({ page, context }) => {
    const first = await installFixture(page, '**/codex/ws', false, true, true)
    first.enableForks('defer')
    await page.goto('/#/thread/alpha')
    await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
    const forks = (fixture: typeof first) => fixture.frames.filter(frame => frame.method === 'thread/fork')
    await expect.poll(() => forks(first).length).toBe(1)

    const other = await context.newPage()
    const second = await installFixture(other, '**/codex/ws', false, true, true)
    second.enableForks('defer')
    await other.goto('/#/thread/alpha')
    const retry = other.getByRole('button', { name: 'Fork again', exact: true })
    const warning = other.locator('main #fork-feedback')
    const fullFork = other.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
    await fullFork.click()
    await expect(retry).toBeVisible()
    expect(forks(second)).toHaveLength(0)
    await retry.click()
    await expect.poll(() => forks(second).length).toBe(1)

    const leaveSecondUnconfirmed = async () => {
      second.releaseFork('uncertain')
      await expect(warning).toContainText('App Server may have created the fork.')
    }
    if (outcome === 'saved') await leaveSecondUnconfirmed()
    first.releaseFork(outcome)
    if (outcome === 'saved') await expect(page).toHaveURL(/#\/thread\/fork-1$/)
    else {
      await expect(page.locator('main #fork-feedback')).toContainText('Could not fork the conversation.')
      await leaveSecondUnconfirmed()
    }

    await other.reload()
    const turnFork = other.locator('[data-turn-id=middle]').getByRole('button', { name: 'Fork', exact: true })
    await turnFork.click()
    await expect(warning).toContainText('App Server may have created the fork.')
    await expect(retry).toBeVisible()
    expect(forks(second)).toHaveLength(1)

    second.enableForks()
    await retry.click()
    await expect(other).toHaveURL(/#\/thread\/fork-2$/)
    await expect(other.getByText('Middle answer', { exact: true })).toBeVisible()
    await expect(other.getByText('Later answer', { exact: true })).toHaveCount(0)
    await (await relatedThreadLink(other, 'Source conversation')).click()
    await expect(other).toHaveURL(/#\/thread\/alpha$/)
    await fullFork.click()
    await expect(other).toHaveURL(/#\/thread\/fork-3$/)
    expect(forks(second).map(frame => frame.params)).toEqual([
      { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'later' },
      { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'middle' },
      { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'later' },
    ])
    expect(forks(first)).toHaveLength(1)
  })
}

test('expires a retry for an old fork flag after another tab records a new attempt', { tag: ['@fork', '@persistence', '@protocol'] }, async ({ page, context }) => {
  const first = await installFixture(page, '**/codex/ws', false, true, true)
  first.enableForks()
  await page.goto('/#/thread/alpha')
  await page.evaluate(() => localStorage.setItem('codex-webui.v2.fork-unconfirmed.alpha', 'true'))
  const fork = page.locator('[data-turn-id=middle]').getByRole('button', { name: 'Fork', exact: true })
  const retry = page.getByRole('button', { name: 'Fork again', exact: true })
  const feedback = page.locator('main #fork-feedback')
  await fork.click()
  await expect(retry).toBeVisible()
  const forks = (fixture: typeof first) => fixture.frames.filter(frame => frame.method === 'thread/fork')
  expect(forks(first)).toHaveLength(0)

  const other = await context.newPage()
  const second = await installFixture(other, '**/codex/ws', false, true, true)
  second.enableForks()
  await other.goto('/#/thread/alpha')
  const fullFork = other.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
  await fullFork.click()
  const otherRetry = other.getByRole('button', { name: 'Fork again', exact: true })
  await expect(otherRetry).toBeVisible()
  expect(forks(second)).toHaveLength(0)
  await otherRetry.click()
  await expect(other).toHaveURL(/#\/thread\/fork-1$/)
  await (await relatedThreadLink(other, 'Source conversation')).click()
  second.enableForks('uncertain')
  await fullFork.click()
  await expect(other.locator('main #fork-feedback')).toContainText('App Server may have created the fork.')
  expect(forks(second)).toHaveLength(2)

  await retry.click()
  await expect(feedback).toContainText('The previous fork status changed.')
  await expect(retry).toBeHidden()
  expect(forks(first)).toHaveLength(0)
  await fork.click()
  await expect(feedback).toContainText('App Server may have created the fork.')
  await expect(retry).toBeVisible()
  expect(forks(first)).toHaveLength(0)
  await retry.click()
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)
  expect(forks(first).map(frame => frame.params)).toEqual([
    { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'middle' },
  ])
})

test('invalidates the offered fork retry when switching conversations or reconnecting', { tag: ['@fork', '@connection', '@threads'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks('uncertain')
  const fork = page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
  const retry = page.getByRole('button', { name: 'Fork again', exact: true })
  const warning = page.getByRole('main').getByText('App Server may have created the fork.', { exact: false })
  await page.goto('/#/thread/alpha')
  await fork.click()
  await expect(warning).toBeVisible()
  await fork.click()
  await expect(retry).toBeVisible()
  await page.locator('[data-thread-id=beta]').click()
  await expect(page).toHaveURL(/#\/thread\/beta$/)
  await expect(retry).toBeHidden()
  await page.locator('[data-thread-id=alpha]').click()
  await expect(fork).toBeVisible()
  await expect(retry).toBeHidden()
  await fork.click()
  await expect(retry).toBeVisible()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect(fork).toBeVisible()
  await expect(retry).toBeHidden()
  await fork.click()
  await expect(retry).toBeVisible()
  expect(fixture.frames.filter(frame => frame.method === 'thread/fork')).toHaveLength(1)
})

test('retires an offered fork retry when a New thread link is visited and Back returns to the source', { tag: ['@fork', '@threads', '@composer'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks('uncertain')
  const fork = page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true })
  const retry = page.getByRole('button', { name: 'Fork again', exact: true })
  const feedback = page.locator('main #fork-feedback')
  await page.goto('/#/thread/alpha')
  await fork.click()
  await expect(feedback).toContainText('App Server may have created the fork.')
  await fork.click()
  await expect(retry).toBeVisible()

  await page.evaluate(() => { location.hash = '#/new' })
  await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await expect(fork).toBeVisible()
  await expect(retry).toBeHidden()
  await fork.click()
  await expect(retry).toBeVisible()
  expect(fixture.frames.filter(frame => frame.method === 'thread/fork')).toHaveLength(1)
})

for (const goBack of [false, true]) {
  test(`retires the fork preflight when entering New thread${goBack ? ' and returning to the source' : ''}`, { tag: ['@fork', '@threads', '@composer'] }, async ({ page }) => {
    const fixture = await installFixture(page, '**/codex/ws', false, true, true)
    fixture.enableForks('defer')
    await page.goto('/#/thread/alpha')
    await page.evaluate(() => localStorage.setItem('codex-webui.v2.fork-unconfirmed.alpha', 'true'))
    const fork = page.locator('[data-turn-id=middle]').getByRole('button', { name: 'Fork', exact: true })
    await fork.click()
    const match = (params: Record<string, unknown>) => (params.includedThreadIds as string[] | undefined)?.[0] === 'alpha'
    const checks = () => fixture.frames.filter(frame => frame.method === 'thread/list' && match(frame.params ?? {})).length
    const previous = checks()
    const release = fixture.holdThreadPage(match)
    await page.getByRole('button', { name: 'Fork again', exact: true }).click()
    await expect.poll(checks).toBe(previous + 1)
    const feedback = page.locator('#fork-feedback')
    await expect(feedback).toContainText('Creating conversation fork…')
    await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeVisible()
    const draft = page.getByRole('textbox', { name: 'Message' })
    await draft.fill('Keep my new draft')
    const newUrl = page.url()
    if (goBack) {
      await page.goBack()
      await expect(page).toHaveURL(/#\/thread\/alpha$/)
    }

    release()
    await expect.poll(async () => ({
      creating: await feedback.isVisible(),
      requests: fixture.frames.filter(frame => frame.method === 'thread/fork').length,
    })).toEqual({ creating: false, requests: 0 })
    if (goBack) await expect(page).toHaveURL(/#\/thread\/alpha$/)
    else {
      await expect(page).toHaveURL(newUrl)
      await expect(draft).toHaveValue('Keep my new draft')
    }
  })
}

test('keeps the mobile New thread draft and offers Open fork after a late fork acknowledgment', { tag: ['@fork', '@threads', '@composer', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks('defer')
  await page.goto('/#/thread/alpha')
  await page.evaluate(() => localStorage.setItem('codex-webui.v2.fork-unconfirmed.alpha', 'true'))
  await page.locator('[data-turn-id=middle]').getByRole('button', { name: 'Fork', exact: true }).click()
  await page.getByRole('button', { name: 'Fork again', exact: true }).click()
  const forks = () => fixture.frames.filter(frame => frame.method === 'thread/fork').map(frame => frame.params)
  await expect.poll(forks).toEqual([
    { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'middle' },
  ])
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeVisible()
  const newUrl = page.url()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Keep this new draft')
  await expect(page.locator('#fork-feedback')).toBeHidden()
  const draftBox = await draft.boundingBox()

  fixture.releaseFork()
  const toast = page.getByRole('region', { name: 'Fork notification' })
  await expect(toast).toHaveCount(1)
  await expect(toast).toContainText('Fork created from "Alpha".')
  const box = (await toast.boundingBox())!
  expect(box.x + box.width / 2).toBeCloseTo(195, 0)
  expect(box.y).toBeLessThan(16)
  expect((await toast.getByRole('button', { name: 'Dismiss fork notification' }).boundingBox())?.height).toBeGreaterThanOrEqual(44)
  const open = toast.getByRole('link', { name: 'Open fork', exact: true })
  await expect(open).toBeVisible()
  await expect(open).toHaveAttribute('href', '#/thread/fork-1')
  await expect(page).toHaveURL(newUrl)
  await expect(draft).toHaveValue('Keep this new draft')
  await expect(draft).toBeFocused()
  expect(await draft.boundingBox()).toEqual(draftBox)
  expect(forks()).toHaveLength(1)
  await open.click()
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)
  await expect(page.getByText('Middle answer', { exact: true })).toBeVisible()
  await expect(page.getByText('Later answer', { exact: true })).toHaveCount(0)
  await page.goBack()
  await expect(page).toHaveURL(newUrl)
  await expect(draft).toHaveValue('Keep this new draft')
  await expect(toast).toHaveCount(0)
})

test('dismisses a fork toast on Back from New thread to the same source', { tag: ['@fork', '@threads', '@composer'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks('defer')
  await page.goto('/#/thread/alpha')
  await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
  await expect.poll(() => fixture.frames.some(frame => frame.method === 'thread/fork')).toBe(true)
  await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
  await expect(page.locator('#title')).toHaveText('New thread')
  fixture.releaseFork()
  const toast = page.getByRole('region', { name: 'Fork notification' })
  await expect(toast).toBeVisible()
  await page.goBack()
  await expect(page.locator('#title')).toHaveText('Alpha')
  await expect(toast).toHaveCount(0)
  await page.goForward()
  await expect(page.locator('#title')).toHaveText('New thread')
  await expect(toast).toHaveCount(0)
})

test('browses server files, copies paths, and recovers from directory errors', { tag: '@workspace' }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: (text: string) => { document.documentElement.dataset.clipboard = text },
    } })
  })
  await page.goto('/#/thread/alpha')
  await page.getByLabel('Attachments', { exact: true }).click()
  const workspace = page.getByRole('button', { name: 'Workspace files' })
  await workspace.click()
  const dialog = page.getByRole('dialog', { name: 'Workspace files' })
  const path = dialog.getByLabel('Absolute directory path')
  await expect(path).toHaveValue('/workspace/alpha')
  await dialog.getByRole('button', { name: 'Directory · assets', exact: true }).click()
  await expect(dialog.getByText('No entries.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Parent directory' }).click()
  await dialog.getByRole('button', { name: 'File · <img src=x>.html', exact: true }).click()
  await expect(dialog.getByText('Regular file', { exact: true })).toBeVisible()
  await expect(dialog.locator('img')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'File · space é.txt' }).click()
  await expect(dialog.getByText('Symbolic link · Regular file')).toBeVisible()
  await dialog.getByRole('button', { name: 'Copy workspace-relative path' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-clipboard', 'space é.txt')
  await dialog.getByRole('button', { name: 'Copy absolute path' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-clipboard', '/workspace/alpha/space é.txt')
  await path.fill('/workspace/alpha/denied')
  await dialog.getByRole('button', { name: 'Go to directory' }).click()
  await expect(dialog.getByText('Permission denied while reading the directory.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Refresh directory' }).click()
  await expect.poll(() => fixture.frames.filter(frame => frame.params?.path === '/workspace/alpha/denied').length).toBe(2)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(workspace).toBeFocused()
})

test('searches Workspace files and inserts a quoted path over selected draft text', { tag: ['@workspace', '@composer', '@threads'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Review FILE next')
  await draft.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(7, 11))
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Workspace files' }).click()
  const dialog = page.getByRole('dialog', { name: 'Workspace files' })
  const search = dialog.getByLabel('Search files in the conversation workspace')
  const results = dialog.getByLabel('File search results')

  await search.fill('old')
  await expect.poll(() => fixture.frames.some(frame => frame.method === 'fuzzyFileSearch' && frame.params?.query === 'old')).toBe(true)
  await search.fill('spa')
  const match = results.getByRole('button', { name: 'space é.txt' })
  await expect(match).toBeVisible()
  expect(fixture.frames.findLast(frame => frame.method === 'fuzzyFileSearch')?.params).toMatchObject({
    roots: ['/workspace/alpha'], query: 'spa',
  })
  fixture.releaseSearch()
  fixture.notify('thread/name/updated', { threadId: 'alpha', threadName: 'Search reply delivered' })
  await expect(page).toHaveTitle(/Search reply delivered/)
  await expect(results.getByRole('button')).toHaveCount(1)
  await match.click()
  await expect(dialog.getByText('Symbolic link · Regular file')).toBeVisible()
  await dialog.getByRole('button', { name: 'Insert path reference' }).click()
  await expect(dialog).toBeHidden()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Review "/workspace/alpha/space é.txt" next')
  expect(fixture.frames.some(frame => ['fs/readFile', 'fs/writeFile', 'turn/start'].includes(frame.method ?? ''))).toBe(false)
})

test('types and sends a literal @filename once from the normal composer', { tag: ['@composer', '@workspace'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await expect(draft).toHaveAttribute('placeholder', 'Type a message…')
  await expect(page.getByRole('button', { name: 'Expand message input' })).toHaveAttribute('aria-expanded', 'false')
  await page.clock.install()
  await draft.pressSequentially('@README')
  await expect(draft).toHaveValue('@README')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  await page.clock.runFor(300)
  await expect(page.getByRole('region', { name: 'Workspace path completion' })).toHaveCount(0)
  expect(fixture.frames.filter(frame => frame.method === 'fuzzyFileSearch')).toHaveLength(0)

  await draft.press('Enter')
  const starts = () => fixture.frames.filter(frame => frame.method === 'turn/start')
  await expect.poll(() => starts().map(frame => frame.params?.input)).toEqual([
    [{ type: 'text', text: '@README', text_elements: [] }],
  ])
  await expect(draft).toHaveValue('')
  expect(starts()).toHaveLength(1)
  expect(fixture.frames.filter(frame => frame.method === 'fuzzyFileSearch')).toHaveLength(0)
})

test('validates picker, drop and paste images and clears only the acknowledged draft inputs', { tag: ['@workspace', '@composer', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.deferSubmit()
  await page.goto('/#/thread/alpha')
  await page.getByLabel('Attachments', { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Attach images' })).toBeEnabled()
  const input = page.locator('#attachment-input')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const attachments = page.getByRole('region', { name: 'Draft attachments' })
  await input.setInputFiles([
    { name: 'oversized.png', mimeType: 'image/png', buffer: Buffer.alloc(2 * 1024 * 1024 + 1) },
    { name: '<img src=x>.png', mimeType: 'image/png', buffer: Buffer.from('<svg onload=alert(1)>') },
  ])
  await draft.fill('Compare these')
  await expect(attachments).toContainText('Choose an image between 1 byte and 2 MiB.')
  await expect(attachments).toContainText('Choose a readable PNG or JPEG')
  await expect(attachments.locator('img')).toHaveCount(0)
  await expect(send).toBeDisabled()
  await page.getByRole('button', { name: 'Remove oversized.png' }).click()
  await page.getByRole('button', { name: 'Remove <img src=x>.png' }).click()
  await input.setInputFiles({ name: 'first.png', mimeType: 'application/octet-stream', buffer: png })

  const drop = await page.evaluateHandle(data => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(atob(data), char => char.charCodeAt(0))], 'drop.png', { type: 'image/png' }))
    return transfer
  }, png.toString('base64'))
  await draft.dispatchEvent('dragenter', { dataTransfer: drop })
  await expect(page.locator('#composer')).toHaveAttribute('data-file-drag', 'true')
  await draft.dispatchEvent('drop', { dataTransfer: drop })
  await expect(attachments.getByRole('img')).toHaveCount(2)
  await send.click()
  await expect.poll(() => fixture.frames.filter(frame => frame.method === 'turn/start').length).toBe(1)
  expect(fixture.frames.find(frame => frame.method === 'turn/start')?.params?.input).toEqual([
    { type: 'text', text: 'Compare these', text_elements: [] },
    { type: 'image', url: imageUrl }, { type: 'image', url: imageUrl },
  ])
  await draft.fill('Future draft')
  await draft.evaluate((textarea, data) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(atob(data), char => char.charCodeAt(0))], 'paste.png', { type: 'image/png' }))
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  }, png.toString('base64'))
  await expect(attachments.getByRole('img')).toHaveCount(1)
  fixture.releaseSubmit()
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeEnabled()
  await expect(attachments.getByRole('img')).toHaveCount(1)
  await expect(attachments).toContainText('paste.png')
  await expect(draft).toHaveValue('Future draft')
  await page.getByRole('button', { name: 'Steer', exact: true }).click()
  await expect(attachments).toBeHidden()
  expect(fixture.frames.findLast(frame => frame.method === 'turn/steer')?.params?.input).toEqual([
    { type: 'text', text: 'Future draft', text_elements: [] }, { type: 'image', url: imageUrl },
  ])
})

test('loads only safe inline historical images on demand in a mobile conversation', { tag: ['@workspace', '@history', '@mobile'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  const requests: string[] = []
  await page.route('https://unsafe.example.test/**', route => {
    requests.push(route.request().url())
    return route.abort()
  })
  fixture.setRecentItems([{ id: 'history', type: 'userMessage', content: [
    { type: 'text', text: '<script>unsafe</script>' },
    { type: 'image', url: imageUrl },
    { type: 'image', url: 'https://unsafe.example.test/image.png' },
    { type: 'image', url: 'data:image/svg+xml;base64,PHN2Zy8+' },
    { type: 'image', fileId: 'fixture-file-id' },
    { type: 'localImage', path: '/server/a.png' },
    { type: 'mention', name: 'example', path: '/server/é.txt' },
    { type: 'future' },
  ] }])
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/#/thread/alpha')
  const history = page.locator('#scroll')
  await expect(page.getByText('<script>unsafe</script>', { exact: true })).toBeVisible()
  await expect(page.getByText('Server image: /server/a.png · Content unavailable')).toBeVisible()
  await expect(page.getByText('fixture-file-id', { exact: false })).toBeVisible()
  await expect(page.getByText('Native mention · example · /server/é.txt')).toBeVisible()
  await expect(page.getByText('Unsupported native input')).toBeVisible()
  await expect(history.getByRole('img')).toHaveCount(0)
  const toggles = history.getByText('Inline image', { exact: true })
  await toggles.first().click()
  await expect(history.getByRole('img')).toBeVisible()
  await toggles.last().click()
  await expect(history.getByText('Image content is unavailable.', { exact: true })).toBeVisible()
  expect(requests).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
})

test('isolates pending images across threads and endpoints and preserves uncertain sends until reload', { tag: ['@workspace', '@connection', '@composer', '@persistence', '@threads'] }, async ({ page, baseURL }) => {
  const localEndpoint = new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href
  const remoteEndpoint = 'wss://images-remote.example.test/codex/ws'
  const fixture = await installFixture(page, localEndpoint)
  await installFixture(page, remoteEndpoint, true)
  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await page.getByLabel('Attachments', { exact: true }).click()
  const picker = page.getByRole('button', { name: 'Attach images' })
  const attachments = page.getByRole('region', { name: 'Draft attachments' })
  await expect(picker).toBeEnabled()
  await page.locator('#attachment-input').setInputFiles({ name: 'local.png', mimeType: 'image/png', buffer: png })
  await expect(attachments.getByRole('img')).toBeVisible()
  await page.evaluate(() => { location.hash = '#/thread/beta' })
  await expect(page.getByRole('heading', { name: 'Beta', exact: true })).toBeVisible()
  await expect(attachments).toBeHidden()
  await page.evaluate(() => { location.hash = '#/thread/alpha' })
  await expect(attachments).toContainText('local.png')

  const settings = page.getByRole('button', { name: 'Connection Settings', exact: true })
  const url = page.getByLabel('WebSocket URL')
  const save = page.getByRole('button', { name: 'Save and Connect' })
  await openSidebarOptions(page)
  await settings.click()
  await url.fill(remoteEndpoint)
  await save.click()
  await page.getByRole('link', { name: /^(?:Unread )?Remote Alpha/ }).click()
  await expect(attachments).toBeHidden()
  await openSidebarOptions(page)
  await settings.click()
  await url.fill('')
  await save.click()
  await expect(attachments).toContainText('local.png')

  fixture.disconnectSubmit()
  await draft.fill('Keep this text')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Disconnected')
  await expect(attachments).toBeHidden()
  await expect(draft).toHaveValue('')
  await page.getByRole('button', { name: 'Review stashed message' }).click()
  await expect(page.getByRole('dialog', { name: 'Send unconfirmed' })).toContainText('local.png')
  await page.reload()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await expect(attachments).toBeHidden()
  await expect(draft).toHaveValue('')
  await page.getByRole('button', { name: 'Review stashed message' }).click()
  const dialog = page.getByRole('dialog', { name: 'Send unconfirmed' })
  await expect(dialog).toContainText('Keep this text')
  await expect(dialog).toContainText('Reattach images')
  await dialog.getByRole('button', { name: 'Restore to draft' }).click()
  await expect(draft).toHaveValue('Keep this text')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
})

test('keeps large directories navigable without rendering every entry at once', { tag: '@workspace' }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Workspace files' }).click()
  const dialog = page.getByRole('dialog', { name: 'Workspace files' })
  await dialog.getByLabel('Absolute directory path').fill('/workspace/large')
  await dialog.getByRole('button', { name: 'Go to directory' }).click()
  await expect(dialog.getByText('Entries 1–100 of 201')).toBeVisible()
  await expect(dialog.locator('#workspace-files-list button')).toHaveCount(100)
  await dialog.getByRole('button', { name: 'Next entries' }).click()
  await expect(dialog.getByRole('button', { name: 'File · file-100.txt' })).toBeFocused()
  await dialog.getByRole('button', { name: 'Next entries' }).click()
  await expect(dialog.getByRole('button', { name: 'File · file-200.txt' })).toBeFocused()
  await expect(dialog.getByRole('button', { name: 'Next entries' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Previous entries' }).click()
  await expect(dialog.getByText('Entries 101–200 of 201')).toBeVisible()
  expect(fixture.frames.filter(frame => frame.method === 'fs/readDirectory'
    && frame.params?.path === '/workspace/large')).toHaveLength(1)
})

test('rechecks Python and previews, copies and downloads bounded workspace content', { tag: ['@markdown', '@workspace', '@connection', '@protocol', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 750 })
  const fixture = await installFixture(page)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: (text: string) => { document.documentElement.dataset.clipboard = text },
    } })
  })
  await page.goto('/#/thread/alpha')
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Workspace files' }).press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Workspace files' })
  await expect(dialog.getByText(/Python operations unavailable/)).toBeVisible()
  await expect(dialog.getByRole('button', { name: /File.*space é.txt/ })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Attach files' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Attach images' })).toBeEnabled()
  fixture.enableWorkspaceCommands()
  await page.getByRole('button', { name: 'Workspace files' }).click()
  await dialog.getByRole('button', { name: 'Recheck Python' }).click()
  await expect(dialog.getByText(/Python 3.11.1 on linux/)).toBeVisible()
  for (const name of ['example.txt', 'large.log']) {
    await dialog.getByRole('button', { name: `File · ${name}`, exact: true }).click()
    await dialog.getByRole('button', { name: 'Preview text' }).press('Enter')
    await expect(dialog.getByLabel('File contents', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Preview text' })).toBeFocused()
    if (name === 'example.txt') {
      await dialog.getByRole('button', { name: 'Copy complete file' }).click()
      await expect(page.locator('html')).toHaveAttribute('data-clipboard', /line 1\n\t<img/)
      await expect(dialog.locator('img')).toHaveCount(0)
    } else {
      await expect(dialog.getByText(/Truncated preview/)).toBeVisible()
      await expect(dialog.getByRole('button', { name: 'Copy complete file' })).toHaveCount(0)
      await expect(dialog.getByRole('button', { name: 'Copy visible preview' })).toBeVisible()
    }
  }
  await dialog.getByRole('button', { name: 'File · pixel.png' }).click()
  await dialog.getByRole('button', { name: 'Preview image' }).click()
  await expect(dialog.getByRole('img', { name: 'pixel.png' })).toBeVisible()
  await dialog.getByRole('button', { name: 'File · binary.zip' }).click()
  await expect(dialog.getByRole('img')).toHaveCount(0)
  fixture.commands.holdDownload()
  await dialog.getByRole('button', { name: 'Download file' }).click()
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('value', '2')
  await dialog.getByRole('button', { name: 'Cancel operation' }).press('Enter')
  await expect(dialog.getByText('File operation cancelled.')).toBeVisible()
  fixture.commands.release()
  const download = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Download file' }).click()
  const file = await download
  expect(file.suggestedFilename()).toBe('binary.zip')
  expect(await readFile(await file.path())).toEqual(fixture.commands.contents.get('binary.zip'))
  expect(fixture.frames.filter(frame => frame.method === 'command/exec'
    && (frame.params?.command as string[])[3].includes('sys.version_info'))).toHaveLength(2)
  expect(fixture.frames.some(frame => frame.method === 'turn/start')).toBe(false)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
})

test('automatically uploads selected files to each thread’s working directory and submits references only on Send', { tag: ['@workspace', '@threads', '@composer', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  fixture.enableWorkspaceCommands()
  await page.goto('/#/thread/alpha')
  const attachments = page.getByRole('region', { name: 'Draft attachments' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const draft = page.getByRole('textbox', { name: 'Message' })

  for (const { id, cwd, name } of [alpha, beta]) {
    if (id === beta.id) await page.locator('#threads [data-thread-id=beta]').click()
    await expect(page.locator('main #title')).toHaveText(name)
    await page.getByLabel('Attachments', { exact: true }).click()
    const pick = page.getByRole('button', { name: 'Attach files', exact: true })
    await expect(pick).toBeEnabled()
    await expect(pick).toHaveAccessibleDescription(/blank, uploads go directly into the current thread’s working directory/)
    const files = (id === alpha.id ? ['packet.txt'] : ['packet.txt', 'notes.txt']).map(filename => ({
      name: filename, mimeType: 'text/plain', buffer: Buffer.from(`${name} ${filename}`),
    }))
    const choosing = page.waitForEvent('filechooser')
    await pick.click()
    await (await choosing).setFiles(files)
    await expect(attachments.getByText('Server path ready', { exact: true })).toHaveCount(files.length)
    await expect(attachments.getByRole('button', { name: /^Upload / })).toHaveCount(0)
    expect(fixture.frames.some(frame => frame.method === 'turn/start' && frame.params?.threadId === id)).toBe(false)
    const paths = files.map(file => {
      const path = `${cwd}/0123456789abcdef0123456789abcdef-${file.name}`
      expect(fixture.commands.uploaded.get(path)).toEqual(file.buffer)
      return `Uploaded server file (path reference): "${path}"`
    })
    await draft.fill('Check this file')
    await send.click()
    await expect.poll(() => fixture.frames.find(frame => frame.method === 'turn/start' && frame.params?.threadId === id)?.params?.input)
      .toEqual([{ type: 'text', text: ['Check this file', ...paths].join('\n'), text_elements: [] }])
  }
  expect(fixture.commands.uploaded.size).toBe(3)
  const uploads = fixture.frames.filter(frame => frame.method === 'command/exec'
    && (frame.params?.command as string[])[3].includes('def upload('))
  expect(uploads.map(frame => (frame.params?.command as string[]).slice(4, 6)))
    .toEqual([[alpha.cwd, 'cwd'], [beta.cwd, 'cwd'], [beta.cwd, 'cwd']])
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  const directory = page.getByLabel('Attachment directory on App Server')
  await expect(directory).toHaveValue('')
  await expect(directory).toHaveAccessibleDescription(/Leave blank to upload directly into the current thread’s working directory/)
})

test('holds files for explicit upload when the thread has no valid working directory', { tag: ['@workspace', '@threads', '@composer'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  fixture.setThreadCwd('alpha', '')
  fixture.setThreadCwd('beta', 'relative/beta')
  fixture.enableWorkspaceCommands()
  await page.goto('/#/thread/alpha')
  const attachments = page.getByRole('region', { name: 'Draft attachments' })
  const upload = attachments.getByRole('button', { name: 'Upload local.txt' })
  for (const { id, name } of [alpha, beta]) {
    if (id === beta.id) await page.locator('#threads [data-thread-id=beta]').click()
    await expect(page.locator('main #title')).toHaveText(name)
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeEditable()
    await page.locator('#general-attachment-input').setInputFiles({
      name: 'local.txt', mimeType: 'text/plain', buffer: Buffer.from(name),
    })
    await expect(upload).toBeDisabled()
    await expect(attachments).toContainText('The current thread has no valid Linux working directory.')
  }
  expect(fixture.frames.some(frame => frame.method === 'command/exec' && (frame.params?.command as string[])[3].includes('def upload(')))
    .toBe(false)

  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await page.getByLabel('Attachment directory on App Server').fill('/safe/attachments')
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(upload).toBeEnabled()
  expect(fixture.commands.uploaded.size).toBe(0)
  await upload.click()
  await expect(attachments).toContainText('Server path ready')
  expect([...fixture.commands.uploaded]).toEqual([
    ['/safe/attachments/0123456789abcdef0123456789abcdef-local.txt', Buffer.from('Beta')],
  ])
})

test('automatically uploads picked and dropped files to the configured directory and revalidates saved drafts after reload', { tag: ['@workspace', '@threads', '@composer', '@persistence', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  fixture.deferSubmit()
  await page.addInitScript(() => localStorage.setItem('codex-webui.v2.attachment-directory', '/safe/attachments'))
  await page.goto('/#/thread/alpha')
  const attachments = page.getByRole('region', { name: 'Draft attachments' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const draft = page.getByRole('textbox', { name: 'Message' })
  await page.getByLabel('Attachments', { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Attach files' })).toBeEnabled()
  await page.locator('#general-attachment-input').setInputFiles({
    name: 'packet.zip', mimeType: 'application/zip', buffer: Buffer.from([255, 0, 128]),
  })
  await expect(attachments).toContainText('Server path ready')
  const path = [...fixture.commands.uploaded.keys()][0]
  expect(path).toBe('/safe/attachments/0123456789abcdef0123456789abcdef-packet.zip')
  expect(fixture.commands.uploaded.get(path)).toEqual(Buffer.from([255, 0, 128]))
  await page.reload()
  await expect(attachments).toContainText('Verify availability before sending')
  await expect(send).toBeDisabled()
  await attachments.getByRole('button', { name: 'Verify file packet.zip' }).click()
  await expect(attachments).toContainText('Server path ready')
  await page.locator('#attachment-input').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: png })
  await expect(attachments.getByRole('img')).toBeVisible()
  await draft.fill('Check these files')
  await send.click()
  await expect.poll(() => fixture.frames.find(frame => frame.method === 'turn/start')?.params?.input).toEqual([
    { type: 'text', text: `Check these files\nUploaded server file (path reference): "${path}"`, text_elements: [] },
    { type: 'image', url: imageUrl },
  ])
  await draft.fill('An edit while sending')
  await draft.evaluate(textarea => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['keep'], 'later.txt', { type: 'text/plain' }))
    textarea.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }))
  })
  fixture.releaseSubmit()
  await expect(attachments.getByRole('button', { name: 'Remove packet.zip' })).toHaveCount(0)
  await expect(attachments.getByRole('button', { name: 'Remove later.txt' })).toBeVisible()
  await expect(attachments).toContainText('Server path ready')
  await expect(draft).toHaveValue('An edit while sending')
  const inspect = page.getByRole('button', { name: /Inspect uploaded file.*packet.zip/ })
  expect(fixture.frames.filter(frame => frame.method === 'fs/getMetadata' && frame.params?.path === path)).toHaveLength(0)
  await inspect.click()
  await expect(page.getByRole('dialog', { name: 'Workspace files' }).getByRole('button', { name: 'Download file' })).toBeVisible()
  expect(fixture.frames.filter(frame => frame.method === 'fs/getMetadata' && frame.params?.path === path)).toHaveLength(1)
  expect([...fixture.commands.uploaded]).toEqual([
    [path, Buffer.from([255, 0, 128])],
    ['/safe/attachments/0123456789abcdef0123456789abcdef-later.txt', Buffer.from('keep')],
  ])
})

test('keeps transfer operations in their originating draft and reports cancellation, errors and connection loss', { tag: ['@workspace', '@composer', '@connection', '@protocol'] }, async ({ page, baseURL }) => {
  const local = new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href
  const remote = 'wss://files-remote.example.test/codex/ws'
  const fixture = await installFixture(page, local)
  const remoteFixture = await installFixture(page, remote, true)
  fixture.enableWorkspaceCommands()
  await page.goto('/#/thread/alpha')
  const settings = page.getByRole('button', { name: 'Connection Settings', exact: true })
  const save = page.getByRole('button', { name: 'Save and Connect' })
  await openSidebarOptions(page)
  await settings.click()
  await page.getByLabel('Attachment directory on App Server').fill('/safe/attachments')
  await save.click()
  const attachments = page.getByRole('region', { name: 'Draft attachments' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const attach = async (name: string) => {
    if (await page.locator('#composer-tools').getAttribute('open') === null) {
      await page.getByLabel('Attachments', { exact: true }).click()
    }
    await expect(page.getByRole('button', { name: 'Attach files' })).toBeEnabled()
    await page.locator('#general-attachment-input').setInputFiles({
      name, mimeType: 'application/octet-stream', buffer: Buffer.from('12345'),
    })
  }
  await page.getByRole('textbox', { name: 'Message' }).fill('Keep this draft')
  await attach('hold-thread.bin')
  await expect(attachments.getByRole('progressbar')).toHaveAttribute('value', '5')
  await expect(send).toBeDisabled()
  await page.evaluate(() => { location.hash = '#/thread/beta' })
  await expect(page.getByRole('heading', { name: 'Beta', exact: true })).toBeVisible()
  await expect(attachments).toBeHidden()
  fixture.commands.release()
  await page.evaluate(() => { location.hash = '#/thread/alpha' })
  await expect(attachments).toContainText('Server path ready')
  await attach('hold-cancel.bin')
  await expect(attachments.getByRole('progressbar')).toHaveAttribute('value', '5')
  await attachments.getByRole('button', { name: 'Cancel hold-cancel.bin' }).click()
  await expect(attachments).toContainText('Attachment preparation cancelled')
  fixture.commands.release()
  expect([...fixture.commands.uploaded.keys()].some(path => path.endsWith('hold-cancel.bin'))).toBe(false)
  await expect(send).toBeDisabled()
  await attachments.getByRole('button', { name: 'Remove hold-cancel.bin' }).click()
  await attach('denied.bin')
  await expect(attachments).toContainText(/attachment directory is writable/)
  await expect(send).toBeDisabled()
  await attachments.getByRole('button', { name: 'Remove denied.bin' }).click()
  await attach('hold-endpoint.bin')
  await expect(attachments.getByRole('progressbar')).toHaveAttribute('value', '5')
  await openSidebarOptions(page)
  await settings.click()
  await page.getByLabel('WebSocket URL').fill(remote)
  await expect(page.getByLabel('Attachment directory on App Server')).toHaveValue('')
  await save.click()
  await page.getByRole('link', { name: /^(?:Unread )?Remote Alpha/ }).click()
  await expect(attachments).toBeHidden()
  expect(remoteFixture.frames.some(frame => frame.method === 'command/exec/write')).toBe(false)
  await openSidebarOptions(page)
  await settings.click()
  await page.getByLabel('WebSocket URL').fill('')
  await expect(page.getByLabel('Attachment directory on App Server')).toHaveValue('/safe/attachments')
  await save.click()
  await expect(attachments).toContainText('Check the server directory before selecting the file again.')
  expect(fixture.frames.filter(frame => frame.method === 'command/exec'
    && (frame.params?.command as string[]).at(-1) === 'hold-endpoint.bin')).toHaveLength(1)
})

test('forks through the latest turn on mobile and focuses sidebar search', { tag: ['@fork', '@threads', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const fixture = await installFixture(page, '**/codex/ws', false, true, true)
  fixture.enableForks()
  await page.goto('/#/thread/alpha')
  await page.locator('[data-turn-id=later] > .turn-footer').getByRole('button', { name: 'Fork', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).toHaveURL(/#\/thread\/fork-1$/)
  await expect(page.getByText('Later answer', { exact: true })).toBeVisible()
  expect(fixture.frames.filter(frame => frame.method === 'thread/fork').map(frame => frame.params)).toEqual([
    { threadId: 'alpha', modelProvider: 'fixture-provider', excludeTurns: true, lastTurnId: 'later' },
  ])
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
  const search = page.getByRole('searchbox', { name: 'Search threads' })
  await expect(search).toBeFocused()
  await expect(page.getByLabel('Search scope', { exact: true })).toBeVisible()
  await search.press('Escape')
  await expect(search).toBeHidden()
  await expect(page.getByRole('button', { name: 'Sidebar options' })).toBeFocused()
})

async function expectPickerChoicesInView(menu: Locator) {
  await expect.poll(() => menu.evaluate(node => {
    const menuBounds = node.getBoundingClientRect()
    const viewport = window.visualViewport
    return {
      verticalOverflow: node.scrollHeight - node.clientHeight > 1,
      horizontalOverflow: node.scrollWidth - node.clientWidth > 1,
      panelInView: menuBounds.top >= (viewport?.offsetTop ?? 0) && menuBounds.right <= window.innerWidth,
      optionsInView: [...node.querySelectorAll('button')].every(button => {
        const bounds = button.getBoundingClientRect()
        return bounds.top >= menuBounds.top && bounds.bottom <= menuBounds.bottom
          && bounds.left >= menuBounds.left && bounds.right <= menuBounds.right
          && (window.innerWidth >= 768 || (bounds.height >= 44 && bounds.width >= 44))
      }),
    }
  })).toEqual({ verticalOverflow: false, horizontalOverflow: false, panelInView: true, optionsInView: true })
}

function pickerCatalog() {
  const effort = { ...fastModel, supportedReasoningEfforts: [
    ...fastModel.supportedReasoningEfforts,
    ...Array.from({ length: 11 }, (_, index) => ({ reasoningEffort: `Level ${index + 1}`, description: '' })),
  ] }
  return [effort, ...Array.from({ length: 26 }, (_, index) => model(`Model choice ${index + 1}`))]
}

for (const [width, height] of [[1280, 820], [390, 720]]) {
  test(`keeps every model and effort choice visible without scrolling at ${width}px`, { tag: ['@providers', '@composer', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    const fixture = await installFixture(page)
    const models = pickerCatalog()
    fixture.setModels(models)
    await page.setViewportSize({ width, height })
    await page.goto('/#/thread/alpha')

    const effort = page.locator('#pick-effort')
    const efforts = page.getByRole('group', { name: 'Reasoning effort choices' })
    await effort.click()
    await expect(efforts.getByRole('button')).toHaveCount(15)
    await expectPickerChoicesInView(efforts)
    if (width >= 768) await expect(efforts).toHaveCSS('grid-template-columns', /^\d+(?:\.\d+)?px$/)
    await efforts.getByRole('button', { name: 'Level 11', exact: true }).click()
    await expect(effort).toHaveAttribute('title', 'Reasoning effort: Level 11')
    await expect(effort).toBeFocused()

    const picker = page.locator('#pick-model')
    const choices = page.getByRole('group', { name: 'Model choices' })
    await picker.click()
    const buttons = choices.getByRole('button')
    await expect(buttons).toHaveText(['Automatic (Quick fixture)', 'Quick fixture (server default)',
      ...models.slice(1).map(model => model.displayName)])
    await expectPickerChoicesInView(choices)
    await expect(choices).toHaveCSS('grid-template-columns', /px .*px/)
    await buttons.last().click()
    await expect(picker).toHaveAttribute('title', 'Model: Model choice 26')
    await expect(picker).toBeFocused()
  })
}

test('resizes an open picker and scrolls vertically only when the choices cannot fit', { tag: ['@providers', '@composer', '@mobile'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setModels(pickerCatalog())
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.goto('/#/thread/alpha')
  const picker = page.locator('#pick-model')
  const menu = page.getByRole('group', { name: 'Model choices' })
  const choices = menu.getByRole('button')
  await picker.click()
  await expectPickerChoicesInView(menu)
  await expect(choices.first()).toBeFocused()
  await choices.first().press('Tab')
  await expect(choices.nth(1)).toBeFocused()
  await page.setViewportSize({ width: 320, height: 280 })
  await expect.poll(() => menu.evaluate(node => node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth + 1))
    .toBe(true)
  await expect(choices.nth(1)).toBeFocused()
  await page.setViewportSize({ width: 1280, height: 820 })
  await expectPickerChoicesInView(menu)
  await choices.nth(1).press('Escape')
  await expect(menu).toBeHidden()
  await expect(picker).toBeFocused()

  await page.setViewportSize({ width: 320, height: 280 })
  await picker.click()
  await choices.last().scrollIntoViewIfNeeded()
  await expect.poll(() => menu.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
  await choices.last().click()
  await expect(picker).toHaveAttribute('title', 'Model: Model choice 26')
})

test('keeps code within the conversation column and saves choices from the mobile composer menus', { tag: ['@history', '@composer', '@providers', '@mobile'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRecentItems([agent(`\`\`\`sh\nprintf hello\n\`\`\`\n\n\`\`\`sh\n${'long-line-'.repeat(100)}\n\`\`\``)])
  await page.setViewportSize({ width: 390, height: 760 })
  await page.goto('/#/thread/alpha')
  const blocks = page.locator('.markdown .text-block')
  await expect(blocks).toHaveCount(2)
  const column = page.locator('#timeline')
  const composer = page.locator('#composer')
  for (const [width, height, composerHeight] of [[390, 760, 140.4], [1440, 900, 138.8]]) {
    await page.setViewportSize({ width, height })
    const columnWidth = (await column.boundingBox())!.width
    expect((await blocks.first().boundingBox())!.width).toBeLessThan(columnWidth / 1.5)
    expect((await blocks.last().boundingBox())!.width).toBeLessThanOrEqual(columnWidth)
    expect(await blocks.last().locator('pre').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    expect(await column.evaluate(node => node.scrollWidth)).toBe(columnWidth)
    expect((await composer.boundingBox())!.height).toBeCloseTo(composerHeight, 1)
  }

  await page.setViewportSize({ width: 390, height: 760 })
  const model = page.getByRole('button', { name: /^Model:/ })
  const effort = page.getByRole('button', { name: /^Reasoning effort:/ })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const positions = await Promise.all([model.boundingBox(), effort.boundingBox(), send.boundingBox()])
  expect(new Set(positions.map(box => box!.y)).size).toBe(1)
  await model.press('Enter')
  const models = page.getByRole('group', { name: 'Model choices', exact: true })
  const detailed = models.getByRole('button', { name: otherModel.displayName })
  expect((await models.boundingBox())!.y < (await model.boundingBox())!.y).toBe(true)
  await page.keyboard.press('Shift+Tab')
  await expect(model).toBeFocused()
  await model.press('Escape')
  await expect(models).toBeHidden()
  await model.press('Enter')
  await detailed.click()
  await expect(model).toHaveAccessibleName(`Model: ${otherModel.displayName}`)
  await effort.click()
  await page.getByRole('group', { name: 'Reasoning effort choices' }).getByRole('button', { name: 'high', exact: true }).click()
  await expect(effort).toHaveAccessibleName('Reasoning effort: high')
  await page.reload()
  await expect(model).toHaveAccessibleName(`Model: ${otherModel.displayName}`)
  await expect(effort).toHaveAccessibleName('Reasoning effort: high')
  expect(fixture.frames.some(frame => frame.method === 'turn/start')).toBe(false)
})

async function tapAfterFocusout(container: Locator, candidate: Locator) {
  // Chrome supplies the touch events and click. Inject Safari's blur before the click reaches the candidate.
  await container.evaluate(node => node.addEventListener('click', () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  }, { capture: true, once: true }))
  await candidate.tap()
}

async function cancelTouch(context: BrowserContext, page: Page, candidate: Locator) {
  const bounds = (await candidate.boundingBox())!
  const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
  const chrome = await context.newCDPSession(page)
  try {
    await chrome.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await chrome.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
  } finally {
    await chrome.detach()
  }
}

test.describe('connection diagnostic logs on a touch viewport', () => {
  test.use({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true })

  async function openDiagnostics(page: Page) {
    await page.locator('#show-threads').tap()
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).tap()
    const settings = page.getByRole('dialog', { name: 'Connection Settings' })
    const diagnostics = settings.locator('#connection-diagnostics')
    if (!await diagnostics.evaluate((node: HTMLDetailsElement) => node.open)) await diagnostics.locator('summary').tap()
    return diagnostics
  }

  async function closeDiagnostics(page: Page) {
    await page.getByRole('button', { name: 'Close settings' }).tap()
    const closeThreads = page.locator('#close-sidebar')
    if (await closeThreads.isVisible()) await closeThreads.tap()
  }

  async function downloadLog(page: Page, diagnostics: Locator, kind: 'model' | 'response' = 'model') {
    const waiting = page.waitForEvent('download')
    await diagnostics.getByRole('button', { name: `Download ${kind} log` }).tap()
    const download = await waiting
    const name = download.suggestedFilename()
    expect(name).toMatch(kind === 'model' ? /^model-picker-log-\d{8}-\d{6}\.json$/ : /^response-log-\d{8}-\d{6}\.json$/)
    const raw = await readFile(await download.path(), 'utf8')
    return { name, raw, data: JSON.parse(raw) }
  }

  test('downloads the response disappearance trace after disconnect and retries the same file', { tag: ['@connection', '@history', '@mobile', '@protocol'] }, async ({ page }) => {
    const endpoint = 'wss://response-log-private.example.test/codex/ws'
    const fixture = await installFixture(page, endpoint)
    await page.addInitScript(endpoint => localStorage.setItem('codex-webui.v2.endpoint', endpoint), endpoint)
    await page.goto('/#/thread/alpha')
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    let diagnostics = await openDiagnostics(page)
    await expect(diagnostics.getByRole('button', { name: 'Download response log' })).toBeDisabled()
    await diagnostics.getByRole('button', { name: 'Start response logging' }).tap()
    await expect(diagnostics.locator('#response-log-status')).toContainText(
      'If a response disappears, save from this screen before reloading.',
    )
    await closeDiagnostics(page)

    const ids = { threadId: 'alpha', turnId: 'private-live-turn', itemId: 'private-live-response' }
    const fragments = ['private message ', 'with emoji 🧪']
    const streamCharacters = fragments.join('').length
    for (const delta of fragments) fixture.notify('item/agentMessage/delta', { ...ids, delta })
    const live = page.locator('[data-turn-id="private-live-turn"] [data-type="agentMessage"] > .markdown')
    await expect(live).toHaveText(fragments.join(''))
    const item = { ...agent(''), id: ids.itemId }
    fixture.notify('item/completed', { threadId: ids.threadId, turnId: ids.turnId, item })
    await expect(live).toHaveText('')
    fixture.notify('turn/completed', { threadId: ids.threadId, turn: turn(ids.turnId, 'completed') })
    await expect(page.locator('[data-turn-id="private-live-turn"]')).toHaveAttribute('data-status', 'completed')
    await fixture.sockets.at(-1)!.close({ code: 1011 })
    await expect(page.locator('#status .connection-state-label')).toHaveText('Disconnected')
    diagnostics = await openDiagnostics(page)
    const log = await downloadLog(page, diagnostics, 'response')
    const { entries, discardedEntries } = log.data
    const completion = entries.findIndex((entry: { event: string }) => entry.event === 'item/completed')
    expect(discardedEntries).toBe(0)
    expect(entries.slice(0, completion)).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'stream', streamReceives: 2, streamCharacters }),
      expect.objectContaining({ event: 'render', elementExists: true, bodyHasText: true }),
    ]))
    expect(entries.slice(completion)).toMatchObject([
      { event: 'item/completed', streamReceives: 2, streamCharacters, payload: 'empty', payloadBodyLength: 0 },
      { event: 'before-apply', bodyLength: streamCharacters, completed: false },
      { event: 'after-apply', bodyLength: 0, completed: true },
      { event: 'render', elementExists: true, bodyHasText: false },
      { event: 'turn/completed', payload: 'absent', payloadBodyLength: null },
      { event: 'before-apply', bodyLength: 0, completed: true },
      { event: 'after-apply', bodyLength: 0, completed: true },
      { event: 'render', elementExists: true, bodyHasText: false },
    ])
    for (const [i, entry] of entries.entries()) {
      expect(entry).toMatchObject({ sequence: i + 1, thread: 1, turn: 1, response: 1 })
      expect(entry.elapsedMs).toBeGreaterThanOrEqual(i === 0 ? 0 : entries[i - 1].elapsedMs)
    }
    for (const secret of [endpoint, ...Object.values(ids), ...fragments]) expect(log.raw).not.toContain(secret)
    expect(await downloadLog(page, diagnostics, 'response')).toEqual(log)
    await page.reload()
    diagnostics = await openDiagnostics(page)
    await expect(diagnostics.getByRole('button', { name: 'Start response logging' })).toBeEnabled()
    await expect(diagnostics.getByRole('button', { name: 'Download response log' })).toBeDisabled()
  })

  test('confirms model and effort taps after a destinationless focusout', { tag: ['@providers', '@composer', '@connection', '@mobile'] }, async ({ page, context }) => {
    const endpoint = 'wss://model-log-secret.example.test/codex/ws'
    const fixture = await installFixture(page, endpoint)
    fixture.setRecentItems([agent('private conversation sentinel')])
    await page.addInitScript(endpoint => localStorage.setItem('codex-webui.v2.endpoint', endpoint), endpoint)
    await page.goto('/#/thread/alpha')
    await expect(page.locator('#timeline')).toContainText('private conversation sentinel')

    const modelPicker = page.locator('#pick-model')
    const effortPicker = page.locator('#pick-effort')
    const models = page.locator('#model-choices')
    const efforts = page.locator('#effort-choices')
    const detailed = models.getByRole('button', { name: otherModel.displayName })
    const high = efforts.getByRole('button', { name: 'high', exact: true })
    await expect(modelPicker).toHaveAccessibleName(`Model: ${fastModel.displayName}`)
    let diagnostics = await openDiagnostics(page)
    await diagnostics.getByRole('button', { name: 'Start model logging' }).tap()
    await closeDiagnostics(page)

    const draft = page.locator('#draft')
    await draft.fill('private draft sentinel')
    await page.getByLabel('Attachments', { exact: true }).tap()
    await page.getByRole('button', { name: 'Execution settings', exact: true }).tap()
    await page.locator('#composer-model').selectOption(fastModel.id)
    await page.getByRole('button', { name: 'Done' }).tap()
    const effortSelect = page.locator('#composer-effort')
    await effortSelect.evaluate(node => {
      node.dataset.changes = '0'
      node.addEventListener('change', () => { node.dataset.changes = String(Number(node.dataset.changes) + 1) })
    })

    await modelPicker.tap()
    await tapAfterFocusout(models, detailed)
    await expect(models).toBeHidden()
    await expect(modelPicker).toBeFocused()
    await expect(modelPicker).toHaveAccessibleName(`Model: ${otherModel.displayName}`)

    await effortPicker.tap()
    await tapAfterFocusout(efforts, high)
    await expect(efforts).toBeHidden()
    await expect(effortPicker).toBeFocused()
    await expect(effortPicker).toHaveAccessibleName('Reasoning effort: high')
    await expect(effortSelect).toHaveAttribute('data-changes', '1')

    await modelPicker.tap()
    await expect(detailed).toHaveAttribute('aria-pressed', 'true')
    const automatic = models.getByRole('button', { name: /^Automatic/ })
    await cancelTouch(context, page, automatic)
    await expect(models).toBeVisible()
    await expect(detailed).toHaveAttribute('aria-pressed', 'true')

    // Inspect the menu before releasing the mouse to distinguish pointerdown from click.
    const effortPoint = (await effortPicker.boundingBox())!
    await page.mouse.move(effortPoint.x + effortPoint.width / 2, effortPoint.y + effortPoint.height / 2)
    await page.mouse.down()
    await expect(models).toBeHidden()
    await expect(efforts).toBeHidden()
    await page.mouse.up()
    await expect(efforts).toBeVisible()
    await expect(high).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await expect(efforts).toBeHidden()
    await expect(effortPicker).toBeFocused()

    await modelPicker.press('Enter')
    await expect(detailed).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(models).toBeHidden()
    await expect(effortPicker).toBeFocused()

    diagnostics = await openDiagnostics(page)
    const { raw, data } = await downloadLog(page, diagnostics)
    const entries: Record<string, unknown>[] = data.entries
    const selections = entries.filter(({ event }) => ['candidate-click', 'change', 'selection-result'].includes(String(event)))
    const selected = selections[0]
    expect(selected).toMatchObject({ outcome: 'proceeded', candidate: expect.any(Number), previousSelection: expect.any(Number) })
    expect(selected.candidate).not.toBe(selected.previousSelection)
    expect(selections).toMatchObject([
      { event: 'candidate-click', outcome: 'proceeded', candidate: selected.candidate },
      { event: 'change', selection: selected.candidate },
      { event: 'selection-result', savedSelection: selected.candidate, displayedModel: selected.candidate },
    ])
    const click = entries.indexOf(selected)
    const up = entries.findIndex(entry => entry.event === 'pointerup' && entry.candidate === selected.candidate)
    expect(up).toBeGreaterThanOrEqual(0)
    expect(up).toBeLessThan(click - 2)
    expect(entries.slice(click - 2, click)).toMatchObject([
      { event: 'focusout', target: 'candidate', candidate: selected.candidate, focusDestination: 'no destination' },
      { event: 'click', candidate: selected.candidate },
    ])
    expect(entries.filter(({ event }) => event === 'menu-close')).toMatchObject([
      { reason: 'candidate-selection' },
      { reason: 'outside-pointerdown' },
      { reason: 'outside-focus' },
    ])
    expect(entries).toContainEqual(expect.objectContaining({
      event: 'pointercancel', target: 'candidate', candidate: 'automatic',
    }))
    expect(data.discardedEntries).toBe(0)
    for (const [index, entry] of data.entries.entries()) {
      expect(entry.sequence).toBe(index + 1)
      expect(entry.elapsedMs).toBeGreaterThanOrEqual(data.entries[index - 1]?.elapsedMs ?? 0)
    }
    for (const secret of [endpoint, 'alpha', 'private draft sentinel', 'private conversation sentinel',
      fastModel.model, otherModel.model, fastModel.id, otherModel.id]) {
      expect(raw).not.toContain(secret)
    }

    await closeDiagnostics(page)
    await modelPicker.press('Enter')
    await expect(detailed).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Enter')
    await expect(models).toBeHidden()
    await expect(modelPicker).toBeFocused()
    await expect(modelPicker).toHaveAccessibleName(`Model: ${fastModel.displayName}`)
    expect(fixture.frames.some(frame => frame.method === 'turn/start')).toBe(false)
  })

  test('keeps the latest 500 events, freezes downloads, and clears on restart and reload', { tag: ['@connection', '@history', '@mobile', '@persistence'] }, async ({ page }) => {
    await installFixture(page)
    await page.goto('/#/thread/alpha')
    const picker = page.locator('#pick-model')
    await expect(picker).toBeEnabled()
    await picker.tap()
    await page.locator('#model-choices').getByRole('button', { name: otherModel.displayName }).tap()
    let diagnostics = await openDiagnostics(page)
    await expect(diagnostics.getByRole('button', { name: 'Download model log' })).toBeDisabled()
    await diagnostics.getByRole('button', { name: 'Start model logging' }).tap()
    const empty = await downloadLog(page, diagnostics)
    expect(empty.data).toEqual({ discardedEntries: 0, entries: [] })

    await diagnostics.getByRole('button', { name: 'Start model logging' }).tap()
    await closeDiagnostics(page)
    await picker.evaluate(node => {
      for (let i = 0; i < 507; i++) node.dispatchEvent(new PointerEvent('pointercancel', { pointerType: 'touch' }))
    })
    diagnostics = await openDiagnostics(page)
    const full = await downloadLog(page, diagnostics)
    expect(full.data.discardedEntries).toBe(7)
    expect(full.data.entries).toHaveLength(500)
    expect(full.data.entries[0]).toMatchObject({ sequence: 8, target: 'button', event: 'pointercancel' })
    expect(full.data.entries.at(-1)).toMatchObject({ sequence: 507, target: 'button', event: 'pointercancel' })
    await closeDiagnostics(page)
    await picker.tap()
    await page.locator('#model-choices').getByRole('button', { name: /^Automatic/ }).tap()
    diagnostics = await openDiagnostics(page)
    expect(await downloadLog(page, diagnostics)).toEqual(full)

    await diagnostics.getByRole('button', { name: 'Start model logging' }).tap()
    expect((await downloadLog(page, diagnostics)).data).toEqual(empty.data)
    await page.reload()
    diagnostics = await openDiagnostics(page)
    await expect(diagnostics.getByRole('button', { name: 'Start model logging' })).toBeEnabled()
    await expect(diagnostics.getByRole('button', { name: 'Download model log' })).toBeDisabled()
  })
})

test('preserves unsaved mobile settings across categories until Save and Connect', { tag: ['@connection', '@mobile', '@persistence'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const local = await installFixture(page)
  const destination = 'wss://mobile-settings.example.test/codex/ws'
  const remote = await installFixture(page, destination, true)
  await page.goto('/')
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Connection Settings' })
  const categories = settings.getByRole('group', { name: 'Settings categories' })
  const url = settings.getByLabel('WebSocket URL')
  const compression = settings.getByLabel('Use zstd compression when available')
  const attachment = settings.getByLabel('Attachment directory on App Server')
  const history = settings.getByLabel('SQLite history directory on App Server')
  const box = (await settings.boundingBox())!
  expect([box.x, box.y, box.width, box.height]).toEqual([8, 8, 374, 744])

  await url.fill(destination)
  await compression.uncheck()
  await categories.getByRole('button', { name: 'History & Attachments' }).click()
  await expect(url).toBeHidden()
  await attachment.fill('/private/attachments')
  await history.fill('/private/history')
  await categories.getByRole('button', { name: 'Notifications' }).click()
  await expect(settings.getByText('Browser notifications for the current connection')).toBeVisible()
  await categories.getByRole('button', { name: 'Account' }).click()
  await expect(settings.getByText('Rate limits', { exact: true })).toBeVisible()
  await categories.getByRole('button', { name: 'Connection', exact: true }).click()
  await expect(url).toHaveValue(destination)
  await expect(compression).not.toBeChecked()
  await categories.getByRole('button', { name: 'History & Attachments' }).click()
  await expect(attachment).toHaveValue('/private/attachments')
  await expect(history).toHaveValue('/private/history')
  expect(remote.frames).toHaveLength(0)
  expect(local.closed).toHaveLength(0)

  await history.fill('relative-path')
  await categories.getByRole('button', { name: 'Connection', exact: true }).click()
  await settings.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(history).toBeFocused()
  await expect(history).toHaveAttribute('aria-invalid', 'true')
  await history.fill('/private/history')
  await settings.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(settings).toBeHidden()
  await expect.poll(() => remote.frames.filter(frame => frame.method === 'initialize')).toHaveLength(1)
  await expect.poll(() => local.closed.length).toBe(1)
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await categories.getByRole('button', { name: 'History & Attachments' }).click()
  await expect(history).toHaveValue('/private/history')
  await settings.getByRole('button', { name: 'Close settings' }).click()
  await expect(settings).toBeHidden()
})

test('requires confirmation for a permitted mobile approval decision and disarms an expired request', { tag: ['@approvals-subagents', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Recent history')).toBeVisible()
  const params = {
    threadId: 'alpha', turnId: 'approval-turn', itemId: 'command',
    reason: 'Review the command before continuing.', command: 'git status', cwd: '/workspace',
    availableDecisions: ['accept', 'decline'],
  }
  const summary = page.locator('#approval-summary')
  const dialog = page.getByRole('dialog', { name: 'Command approval' })
  const approve = dialog.getByRole('radio', { name: 'Approve once' })
  const confirm = dialog.getByRole('button', { name: 'Confirm decision' })
  fixture.request('expires', 'item/commandExecution/requestApproval', params)
  const reason = dialog.getByText(params.reason, { exact: true })
  const details = dialog.getByLabel('Approval details')
  await expect(details).toContainText('git status')
  await expect(details).toContainText('Working directory: /workspace')
  expect((await reason.boundingBox())!.y).toBeLessThan((await details.boundingBox())!.y)
  await expect(dialog.getByRole('button', { name: 'Cancel turn' })).toBeHidden()
  await expect(confirm).toBeDisabled()
  await expect(approve).not.toBeChecked()
  await approve.check()
  await expect(confirm).toBeEnabled()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(summary).toBeVisible()
  expect(fixture.responses.size).toBe(0)
  await summary.click()
  await expect(approve).not.toBeChecked()
  await approve.check()
  fixture.notify('serverRequest/resolved', { requestId: 'expires', threadId: 'alpha' })
  await expect(dialog.getByText('This approval request has expired.')).toBeVisible()
  await expect(confirm).toBeDisabled()
  await confirm.evaluate((node: HTMLButtonElement) => node.click())
  expect(fixture.responses.size).toBe(0)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(summary).toBeHidden()

  fixture.request('current', 'item/commandExecution/requestApproval', params)
  await approve.check()
  await confirm.evaluate((node: HTMLButtonElement) => { node.click(); node.click() })
  await expect(dialog).toBeHidden()
  await expect.poll(() => fixture.frames.filter(frame => frame.id === 'current').map(frame => frame.result))
    .toEqual([{ decision: 'accept' }])
})

const nativeSkill = (name: string, path: string) => ({ type: 'skill', name, path })
const skillMessage = (id: string, text: string, ...skills: ReturnType<typeof nativeSkill>[]) =>
  ({ id, type: 'userMessage', content: [{ type: 'text', text }, ...skills] })

function fileReads(frames: Frame[]) {
  return frames.filter(frame => frame.method === 'command/exec')
    .map(frame => (frame.params?.command as string[]).slice(4))
    .filter(([, mode]) => mode === 'stat' || mode === 'range' || mode === 'complete')
}

function completeReads(frames: Frame[]) {
  return fileReads(frames).filter(([, mode]) => mode === 'complete')
}

test('renders native skill badges in history and opens the exact selected skill text', { tag: ['@goals-skills', '@workspace', '@history', '@composer', '@protocol', '@mobile'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  const singlePath = '/skills/verified\timplement/SKILL.md'
  const firstPath = `/skills/${'unbroken'.repeat(20)}/SKILL.md`
  const secondPath = '/another/skill/SKILL.md'
  const substitutedPath = '/skills/replacement/SKILL.md'
  const shared = 'same-skill-' + 'long'.repeat(28)
  fixture.setRecentItems([
    skillMessage('none', 'Skill · verified-implement · /ordinary/text'),
    skillMessage('single', 'Single skill message', nativeSkill('verified-implement', singlePath)),
    skillMessage('multiple', 'Multiple skills message', nativeSkill(shared, firstPath), nativeSkill(shared, secondPath)),
    skillMessage('unsupported', 'Unsupported skill path', nativeSkill('unsupported', '/skills/missing/../replacement/SKILL.md')),
  ])
  fixture.commands.contents.set(singlePath, Buffer.from('Old content'))
  fixture.commands.contents.set(firstPath, Buffer.from('First skill'))
  fixture.commands.contents.set(secondPath, Buffer.from('Second skill'))
  fixture.commands.contents.set(substitutedPath, Buffer.from('A different skill'))
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/#/thread/alpha')
  const items = page.locator('.item[data-type=userMessage]')
  const plain = items.filter({ hasText: 'Skill · verified-implement · /ordinary/text' })
  const single = items.filter({ hasText: 'Single skill message' })
  const multi = items.filter({ hasText: 'Multiple skills message' })
  const singleButton = single.getByRole('button', { name: 'Skill verified-implement, open complete text in a new tab' })
  const disclosure = multi.locator('summary').filter({ hasText: 'Skills (2)' })
  await expect(plain.locator('.user-content')).toHaveText('Skill · verified-implement · /ordinary/text')
  await expect(plain.locator('.user-skill-badge')).toHaveCount(0)
  expect(await plain.evaluate(item => item.getBoundingClientRect().top
    - item.querySelector('.user-content')!.getBoundingClientRect().top)).toBe(0)
  await expect(singleButton).toHaveText('Skill verified-implement')
  await expect(singleButton).toHaveCSS('background-color', 'rgb(228, 245, 233)')
  await expect(singleButton.locator('code')).toHaveCSS('font-family', /monospace/)
  await expect(single.locator('.user-content')).toHaveText('Single skill message')
  await expect(multi.locator('.user-content')).toHaveText('Multiple skills message')
  await expect(multi.locator('details')).toHaveJSProperty('open', false)
  expect(fileReads(fixture.frames)).toEqual([])
  await disclosure.press('Space')
  await expect(multi.locator('details')).toHaveJSProperty('open', true)
  await expect(multi.locator('.user-skill-path')).toHaveText([firstPath, secondPath])
  expect(fileReads(fixture.frames)).toEqual([])

  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 760 })
    for (const [badge, item] of [[singleButton, single], [disclosure, multi]] as const) {
      const box = (await badge.boundingBox())!
      const bubble = (await item.locator('.user-content').boundingBox())!
      expect(Math.abs(box.x + box.width - bubble.x - bubble.width)).toBeLessThanOrEqual(1)
      expect(box.y + box.height).toBeLessThan(bubble.y)
    }
    const wrapping = await multi.locator('details').evaluate(details => {
      const lines = (selector: string) => {
        const range = document.createRange()
        range.selectNodeContents(details.querySelector(selector)!)
        return range.getClientRects().length
      }
      return { overflow: details.scrollWidth > details.clientWidth, name: lines('li code'), path: lines('.user-skill-path') }
    })
    expect(wrapping.overflow).toBe(false)
    if (width === 320) {
      expect(wrapping.name).toBeGreaterThan(1)
      expect(wrapping.path).toBeGreaterThan(1)
    }
  }

  const markdown = '# Updated skill\r\n\r\n<b>literal é</b>\r\n'
  const bytes = Buffer.from(`\ufeff${markdown}\0`)
  fixture.commands.contents.set(singlePath, bytes)
  const singlePopup = page.waitForEvent('popup')
  await singleButton.press('Enter')
  const tab = await singlePopup
  await tab.waitForURL(/^blob:/)
  expect(await tab.evaluate(async () => {
    const response = await fetch(location.href)
    return { type: response.headers.get('content-type'), bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
      documentType: document.contentType, isolated: window.opener === null }
  })).toEqual({ type: 'text/plain;charset=utf-8', bytes: [...bytes], documentType: 'text/plain', isolated: true })
  await expect(tab.locator('pre')).toContainText('<b>literal é</b>')
  await expect(tab.locator('b')).toHaveCount(0)
  await tab.close()

  for (const [path, expected] of [[firstPath, 'First skill'], [secondPath, 'Second skill']]) {
    const popup = page.waitForEvent('popup')
    const button = multi.getByRole('button', { name: `Open complete text for ${shared} at ${path} in a new tab` })
    if (path === firstPath) await button.press('Space')
    else await button.click()
    const skill = await popup
    await skill.waitForURL(/^blob:/)
    await expect(skill.locator('body')).toHaveText(expected)
    await skill.close()
  }
  const selectedReads = [singlePath, firstPath, secondPath].map(path => [path, 'complete', '0', String(10 * 1024 * 1024)])
  expect(fileReads(fixture.frames)).toEqual(selectedReads)

  await page.reload()
  await expect(singleButton).toBeVisible()
  await expect(multi.locator('details')).toHaveJSProperty('open', false)
  expect(fileReads(fixture.frames)).toEqual(selectedReads)
  await disclosure.click()
  await expect(multi.locator('.user-skill-path')).toHaveText([firstPath, secondPath])
  expect(fileReads(fixture.frames)).toEqual(selectedReads)
  const popupAttempts = await page.evaluateHandle(() => {
    const open = window.open
    let attempts = 0
    window.open = (...args) => {
      attempts++
      return open(...args)
    }
    return () => attempts
  })
  const unsupported = items.filter({ hasText: 'Unsupported skill path' })
  await unsupported.getByRole('button', { name: 'Skill unsupported, open complete text in a new tab' }).click()
  await expect(unsupported.locator('.user-skill-status')).toHaveText('The skill requires a normalized absolute server file path.')
  expect(await popupAttempts.evaluate(count => count())).toBe(0)
  expect(fileReads(fixture.frames)).toEqual(selectedReads)
})

test('distinguishes same-name skill paths with visually similar characters', { tag: ['@goals-skills', '@workspace', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  const internationalPath = '/skills/日本語/cafe\u0301/SKILL.md'
  const cases = [
    { path: '/skills/Team A/SKILL.md', label: '/skills/Team A/SKILL.md', text: 'Single space' },
    { path: '/skills/Team  A/SKILL.md', label: '/skills/Team%20%20A/SKILL.md', text: 'Two spaces' },
    { path: '/skills/Team\tA/SKILL.md', label: '/skills/Team%09A/SKILL.md', text: 'Tab' },
    { path: '/skills/Team%09A/SKILL.md', label: '/skills/Team%2509A/SKILL.md', text: 'Literal percent sequence' },
    { path: '/skills/team/SKILL.md', label: '/skills/team/SKILL.md', text: 'Plain path' },
    { path: '/skills/te\u200bam/SKILL.md', label: '/skills/te%E2%80%8Bam/SKILL.md', text: 'Zero-width space' },
    { path: '/skills/te%E2%80%8Bam/SKILL.md', label: '/skills/te%25E2%2580%258Bam/SKILL.md', text: 'Literal UTF-8 escape' },
    { path: '/skills/te\u034fam/SKILL.md', label: '/skills/te%CD%8Fam/SKILL.md', text: 'Combining grapheme joiner' },
    { path: '/skills/café/SKILL.md', label: '/skills/caf%C3%A9/SKILL.md', text: 'Precomposed accent' },
    { path: '/skills/cafe\u0301/SKILL.md', label: '/skills/cafe%CC%81/SKILL.md', text: 'Combining accent' },
    { path: internationalPath, label: internationalPath, text: 'International path' },
  ]
  fixture.setRecentItems([
    skillMessage('similar-paths', 'Skills with similar paths', ...cases.map(({ path }) => nativeSkill('shared', path))),
    skillMessage('repeated-path', 'Skills with the exact same path', nativeSkill('shared', internationalPath), nativeSkill('shared', internationalPath)),
  ])
  for (const { path, text } of cases) fixture.commands.contents.set(path, Buffer.from(text))
  await page.goto('/#/thread/alpha')
  const message = page.locator('.item[data-type=userMessage]').filter({ hasText: 'Skills with similar paths' })
  await message.getByText(`Skills (${cases.length})`, { exact: true }).click()
  const rows = message.locator('.user-skills li')
  await expect(rows.locator('.user-skill-path')).toHaveText(cases.map(({ label }) => label), { useInnerText: true })
  for (const { label, text } of cases) {
    const button = message.getByRole('button', { name: `Open complete text for shared at ${label} in a new tab`, exact: true })
    const popup = page.waitForEvent('popup')
    await button.click()
    const tab = await popup
    await tab.waitForURL(/^blob:/)
    await expect(tab.locator('body')).toHaveText(text)
    await tab.close()
  }
  const repeated = page.locator('.item[data-type=userMessage]').filter({ hasText: 'Skills with the exact same path' })
  await repeated.getByText('Skills (2)', { exact: true }).click()
  await expect(repeated.locator('.user-skill-path')).toHaveText([internationalPath, internationalPath], { useInnerText: true })
  expect(fileReads(fixture.frames)).toEqual(cases.map(({ path }) => [path, 'complete', '0', String(10 * 1024 * 1024)]))
})

test('opens skills independently, reports their errors and cancels on thread or connection changes', { tag: ['@goals-skills', '@workspace', '@history', '@connection', '@threads'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  const missing = '/skills/missing.md'
  const oversized = '/skills/oversized.md'
  const invalid = '/skills/invalid.md'
  const held = '/skills/held.md'
  const ready = '/skills/ready.md'
  fixture.commands.contents.set(oversized, Buffer.alloc(10 * 1024 * 1024 + 1))
  fixture.commands.contents.set(invalid, Buffer.from([0xC0, 0x80]))
  fixture.commands.contents.set(held, Buffer.from('A pending skill'))
  fixture.commands.contents.set(ready, Buffer.from('# An independent skill'))
  fixture.setRecentItems([skillMessage('failures', 'Message with skill files',
    nativeSkill('missing', missing), nativeSkill('oversized', oversized), nativeSkill('invalid', invalid),
    nativeSkill('held', held), nativeSkill('ready', ready))])
  await page.goto('/#/thread/alpha')
  const message = page.locator('.item[data-type=userMessage]').filter({ hasText: 'Message with skill files' })
  const disclosure = message.locator('summary')
  const row = (name: string) => message.locator('li').filter({ has: page.getByRole('button', {
    name: `Open complete text for ${name} at /skills/${name}.md in a new tab`, exact: true,
  }) })
  const skill = (name: string) => row(name).getByRole('button')
  const status = (name: string) => row(name).getByRole('status')
  const readPaths = () => completeReads(fixture.frames).map(([path]) => path)
  await disclosure.click()
  const originalOpen = await page.evaluateHandle(() => window.open)
  await page.evaluate(() => { window.open = () => null })
  await skill('held').click()
  await expect(status('held')).toHaveText('Allow pop-ups to open the complete text.')
  expect(readPaths()).toEqual([])
  await page.evaluate(open => { window.open = open }, originalOpen)

  for (const [name, error] of [
    ['missing', 'The file is missing.'],
    ['oversized', 'The file exceeds the size limit for this operation.'],
    ['invalid', 'The file no longer contains valid UTF-8 text.'],
  ]) {
    await skill(name).click()
    await expect(status(name)).toHaveText(error)
    await expect.poll(() => page.context().pages().length).toBe(1)
  }

  async function pendingTab() {
    fixture.commands.holdDownload('held.md')
    const popup = page.waitForEvent('popup')
    await skill('held').click()
    const tab = await popup
    await expect(status('held')).toHaveText('Loading complete text…')
    expect(tab.url()).toBe('about:blank')
    return tab
  }

  const oldThreadTab = await pendingTab()
  await expect.poll(readPaths).toEqual([missing, oversized, invalid, held])
  await skill('held').click()
  const readyPopup = page.waitForEvent('popup')
  await skill('ready').click()
  const readyTab = await readyPopup
  await readyTab.waitForURL(/^blob:/)
  await expect(readyTab.locator('body')).toHaveText('# An independent skill')
  await expect(status('held')).toHaveText('Loading complete text…')
  await expect(status('missing')).toHaveText('The file is missing.')
  await expect(status('ready')).toBeEmpty()
  expect(oldThreadTab.url()).toBe('about:blank')
  expect(readPaths()).toEqual([missing, oversized, invalid, held, ready])
  await readyTab.close()
  await enterStandbyFromSidebar(page)
  await page.evaluate(() => { location.hash = '#/thread/beta' })
  await expect.poll(() => fixture.frames.filter(frame => frame.method === 'command/exec/terminate')).toHaveLength(1)
  await expect.poll(() => oldThreadTab.isClosed()).toBe(true)
  fixture.commands.release()
  await page.locator('#resume').click()
  await expect(message).toHaveCount(0)
  await page.getByRole('link', { name: /Alpha/ }).click()
  await disclosure.click()
  await expect(status('held')).toBeEmpty()

  const oldConnectionTab = await pendingTab()
  await expect.poll(readPaths).toEqual([missing, oversized, invalid, held, ready, held])
  await fixture.sockets.at(-1)!.close({ code: 1011, reason: 'fixture disconnect' })
  await expect.poll(() => oldConnectionTab.isClosed()).toBe(true)
  await expect(status('held')).toHaveText('Complete text read canceled.')
  fixture.commands.release()
  await (await openSidebarOptions(page)).locator('#reconnect').click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  expect(readPaths()).toEqual([missing, oversized, invalid, held, ready, held])
})

for (const pageChange of ['reload', 'cached restore'] as const) {
  test(`closes a pending skill tab and preserves an opened tab on source page ${pageChange}`, { tag: ['@goals-skills', '@workspace', '@history', '@connection'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    fixture.enableWorkspaceCommands()
    const path = '/skills/lifecycle.md'
    fixture.commands.contents.set(path, Buffer.from('Lifecycle skill text'))
    fixture.setRecentItems([skillMessage('lifecycle', 'Skill lifecycle', nativeSkill('lifecycle', path))])
    await page.goto('/#/thread/alpha')
    const button = page.getByRole('button', { name: 'Skill lifecycle, open complete text in a new tab' })
    const status = page.locator('.user-skill-status')
    const readPaths = () => completeReads(fixture.frames).map(([file]) => file)
    async function openSkill() {
      const popup = page.waitForEvent('popup')
      await button.click()
      return popup
    }

    const completed = await openSkill()
    await completed.waitForURL(/^blob:/)
    await expect(completed.locator('body')).toHaveText('Lifecycle skill text')
    fixture.commands.holdDownload('lifecycle.md')
    const pending = await openSkill()
    await expect.poll(readPaths).toEqual([path, path])
    expect(pending.url()).toBe('about:blank')

    if (pageChange === 'reload') {
      await page.reload()
    } else {
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
      await expect.poll(() => pending.isClosed()).toBe(true)
      await expect(status).toHaveText('Complete text read canceled.')
      await expect.poll(() => fixture.frames.filter(frame => frame.method === 'command/exec/terminate')).toHaveLength(1)
      fixture.commands.release()
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    }
    await expect.poll(() => pending.isClosed()).toBe(true)
    await expect(completed.locator('body')).toHaveText('Lifecycle skill text')
    await expect.poll(() => fixture.sockets.length).toBe(2)
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await expect(button).toBeVisible()
    expect(readPaths()).toEqual([path, path])

    const reopened = await openSkill()
    await reopened.waitForURL(/^blob:/)
    await expect(reopened.locator('body')).toHaveText('Lifecycle skill text')
    expect(readPaths()).toEqual([path, path, path])
    await reopened.close()
    await completed.close()
  })
}

test('opens explicit conversation file references and saves original bytes on demand', { tag: ['@markdown', '@workspace', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  fixture.commands.contents.set('image without extension', png)
  fixture.commands.contents.set('moving.webp', Buffer.from(animatedWebp, 'base64'))
  const userText = 'Look at ![Local image](./image%20without%20extension).\n\nNext paragraph.'
  const agentText = [
    'Open [source line](example.txt:2) or [archive](file:///artifacts/binary.zip).',
    '',
    '/artifacts/bare.png and `[example](./example.txt)`',
    '',
    '![Remote alt](https://example.invalid/image.png)',
  ].join('\n')
  fixture.setRecentItems([
    { id: 'user-files', type: 'userMessage', content: [{ type: 'text', text: userText }] },
    agent(agentText),
    { id: 'image-op', type: 'imageView', path: '/artifacts/old.png' },
    { id: 'other-op', type: 'sleep', durationMs: 12 },
  ])
  const workspaceCommands = () => fixture.frames.filter(frame => frame.method === 'command/exec'
    && !frame.params?.sandboxPolicy)
    .map(frame => (frame.params?.command as string[]).slice(4))
  const reads = () => workspaceCommands().filter(args => args.length)
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  const group = page.locator('.operation-group')
  await group.locator('summary').click()
  const user = page.locator('[data-type=userMessage] .markdown')
  const reply = page.locator('[data-type=agentMessage] .markdown')
  const imageButton = user.getByRole('button', { name: 'Local image' })
  const imageOperation = group.getByRole('button', { name: 'Show current image' })
  await expect(imageButton).toBeVisible()
  await expect(imageOperation).toBeVisible()
  await expect(reply.getByText('Remote alt')).toBeVisible()
  await expect(reply.getByText('/artifacts/bare.png', { exact: false })).toBeVisible()
  await expect(reply.getByRole('button', { name: 'example', exact: true })).toHaveCount(0)
  await expect(page.locator('.conversation-file img')).toHaveCount(0)
  expect(workspaceCommands()).toEqual([])

  await imageButton.click()
  const imagePanel = user.locator('p:has(.conversation-file-link) + .conversation-file')
  const image = imagePanel.getByRole('img', { name: 'image without extension' })
  await expect(image).toBeVisible()
  const url = (await image.getAttribute('src'))!
  expect(url).toMatch(/^blob:/)
  expect(await page.evaluate(async src => (await fetch(src)).headers.get('content-type'), url)).toBe('image/png')
  expect(reads().map(([path, mode]) => [path, mode])).toEqual([['/workspace/alpha/image without extension', 'complete']])

  const saveImage = page.waitForEvent('download')
  await imagePanel.getByRole('button', { name: 'Save original file' }).click()
  const saved = await saveImage
  expect(saved.suggestedFilename()).toBe('image without extension')
  expect(await readFile(await saved.path())).toEqual(png)
  expect(reads().filter(([path]) => path.endsWith('/image without extension'))).toHaveLength(2)
  await imagePanel.getByRole('button', { name: 'Close preview' }).click()
  expect(await page.evaluate(async src => await fetch(src).then(() => true, () => false), url)).toBe(false)

  await reply.getByRole('button', { name: 'source line' }).click()
  const mark = reply.locator('mark[data-line="2"]')
  await expect(mark).toHaveText('<img src="x">')
  await expect(reply.locator('img')).toHaveCount(0)
  const popup = page.waitForEvent('popup')
  await reply.getByRole('button', { name: 'Open complete text' }).click()
  const tab = await popup
  await tab.waitForURL(/^blob:/)
  expect(await tab.evaluate(() => window.opener === null)).toBe(true)
  expect(await tab.evaluate(() => document.contentType)).toBe('text/plain')
  await expect(tab.locator('body')).toContainText('<img src="x">')
  await expect(tab.locator('img')).toHaveCount(0)
  await tab.close()

  const file = fixture.commands.contents.get('example.txt')!
  fixture.commands.contents.set('example.txt', Buffer.from('Binary control\0'))
  await reply.getByRole('button', { name: 'Open complete text' }).click()
  await expect(reply.getByRole('status')).toHaveText('The file no longer contains valid UTF-8 text.')
  await expect.poll(() => page.context().pages().length).toBe(1)
  fixture.commands.contents.set('example.txt', file)

  fixture.commands.holdDownload('example.txt')
  const pendingPopup = page.waitForEvent('popup')
  await reply.getByRole('button', { name: 'Open complete text' }).click()
  const pending = await pendingPopup
  await expect(reply.getByRole('status')).toHaveText('Loading complete text…')
  await reply.getByRole('button', { name: 'Close preview' }).click()
  await expect.poll(() => pending.isClosed()).toBe(true)
  await expect(reply.getByRole('button', { name: 'source line' })).toHaveAttribute('aria-expanded', 'false')
  fixture.commands.release()

  const saveBinary = page.waitForEvent('download')
  await reply.getByRole('button', { name: 'archive' }).click()
  const binary = await saveBinary
  expect(binary.suggestedFilename()).toBe('binary.zip')
  expect(await readFile(await binary.path())).toEqual(fixture.commands.contents.get('binary.zip'))
  expect(reads()).toEqual(expect.arrayContaining([
    ['/workspace/alpha/example.txt', 'range', '0', String(256 * 1024)],
    ['/workspace/alpha/example.txt', 'complete', '0', String(10 * 1024 * 1024)],
    ['/artifacts/binary.zip', 'complete', '0', String(10 * 1024 * 1024)],
  ]))

  fixture.notify('item/completed', {
    threadId: 'alpha', turnId: 'recent', item: { id: 'image-op', type: 'imageView', path: '/artifacts/moving.webp' },
  })
  await expect(group.getByText('/artifacts/moving.webp')).toBeVisible()
  await imageOperation.click()
  const moving = group.getByRole('img', { name: 'moving.webp' })
  await expect(moving).toBeVisible()
  expect(await moving.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([3, 2])
  expect(reads().at(-1)?.[0]).toBe('/artifacts/moving.webp')
})

test('highlights and scrolls to the linked text line in both themes', { tag: ['@markdown', '@workspace', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  fixture.commands.contents.set('highlight.txt', Buffer.from(
    Array.from({ length: 150 }, (_, index) => `Line ${index + 1}`).join('\n'),
  ))
  fixture.setRecentItems([agent('Open [the target line](highlight.txt:90).')])
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/#/thread/alpha')
  await page.getByRole('button', { name: 'the target line' }).click()
  const preview = page.locator('.conversation-file pre')
  const line = preview.locator('mark')
  await expect(line).toHaveCount(1)
  await expect(line).toHaveAttribute('data-line', '90')
  await expect(line).toHaveText('Line 90')
  for (const [colorScheme, background] of [
    ['light', 'rgb(255, 240, 179)'],
    ['dark', 'rgb(105, 88, 44)'],
  ] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(line).toHaveCSS('background-color', background)
    await expect(line).toHaveCSS('color', await page.locator('body').evaluate(body => getComputedStyle(body).color))
    expect(await preview.evaluate(pre => Math.abs(pre.scrollTop - pre.querySelector('mark')!.offsetTop))).toBeLessThanOrEqual(1)
  }
})

function fileReadCommands(fixture: Awaited<ReturnType<typeof installFixture>>) {
  return fixture.frames.filter(frame => frame.method === 'command/exec')
    .map(frame => ({ args: (frame.params?.command as string[]).slice(4), id: frame.params?.processId }))
    .filter(({ args }) => ['range', 'complete', 'stat'].includes(args[1]))
}

for (const width of [1280, 390]) for (const colorScheme of ['light', 'dark'] as const) {
  test(`previews Markdown files through Workspace and conversation links in ${colorScheme} at ${width}px`, {
    tag: ['@workspace', '@history', '@markdown', ...(width < 768 ? ['@mobile'] : [])],
  }, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 })
    await page.emulateMedia({ colorScheme })
    const fixture = await installFixture(page)
    await optInToMermaid(page)
    fixture.enableWorkspaceCommands()
    const path = `${alpha.cwd}/README.MD`
    const linked = `${alpha.cwd}/assets/design.markdown`
    const remote = 'https://markdown-file.invalid/'
    const externalRequests: string[] = []
    await page.route(`${remote}**`, route => {
      externalRequests.push(route.request().url())
      return route.abort()
    })
    const text = ['# Markdown README', '[Design document](assets/design.markdown)',
      `![Image alt](${remote}auto.png) <img src="${remote}html.png">`, sharedMarkdown()].join('\r\n\r\n')
    fixture.commands.contents.set('README.MD', Buffer.from(text))
    fixture.commands.contents.set(linked, Buffer.from('# Linked design\n\n[Back to README](../README.MD:3)'))
    fixture.commands.contents.set('notes.MdX', Buffer.from('# Literal MDX\n\n<Component/>'))
    fixture.setRecentItems([agent('[Read README](README.MD) · [Target line](README.MD:3) · [Read MDX](notes.MdX)')])
    await page.addInitScript(() => {
      const values: string[] = []
      Reflect.set(window, 'fileCopies', values)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (value: string) => { values.push(value) } } })
    })
    await page.goto('/#/thread/alpha')
    const reply = page.locator('[data-type=agentMessage]')
    const read = reply.getByRole('button', { name: 'Read README' })
    await expect(read).toBeVisible()
    expect(fileReadCommands(fixture)).toEqual([])
    await read.click()
    const conversationFile = reply.locator('.conversation-file').first()
    const file = (root: Locator) => root.locator('.markdown-file').first()
    const doc = (root: Locator) => file(root).locator(':scope > .markdown-file-presentation > .markdown-preview > .markdown')
    const heading = (root: Locator) => doc(root).getByRole('heading', { name: 'Markdown README' })
    await expect(heading(conversationFile)).toBeVisible()
    await expectSharedMarkdown(doc(conversationFile))
    await expect(doc(conversationFile)).toContainText('<img src="https://markdown-file.invalid/html.png">')
    expect(externalRequests).toEqual([])
    expect(fileReadCommands(fixture).map(read => read.args)).toEqual([[path, 'range', '0', String(256 * 1024)]])
    await doc(conversationFile).getByRole('button', { name: 'Design document' }).click()
    await expect(doc(conversationFile).getByRole('heading', { name: 'Linked design' })).toBeVisible()
    expect(fileReadCommands(fixture).filter(read => read.args[0] === linked)).toHaveLength(1)
    await doc(conversationFile).getByRole('button', { name: 'Close preview' }).click()
    await conversationFile.getByRole('button', { name: 'Close preview' }).click()

    const targeted = reply.getByRole('button', { name: 'Target line' })
    await targeted.click()
    const numbered = reply.locator('.conversation-file').filter({ visible: true })
    const mark = numbered.locator('mark[data-line="3"]')
    await expect(mark).toHaveText('[Design document](assets/design.markdown)')
    await expect(heading(numbered)).toHaveCount(0)
    await file(numbered).locator(':scope > .text-block-heading').getByRole('button', { name: 'Preview', exact: true }).click()
    await expect(heading(numbered)).toBeVisible()
    await file(numbered).locator(':scope > .text-block-heading').getByRole('button', { name: 'Source', exact: true }).click()
    await expect(mark).toBeVisible()
    expect(fileReadCommands(fixture).filter(read => read.args[0] === path)).toHaveLength(2)
    await numbered.getByRole('button', { name: 'Close preview' }).click()
    await reply.getByRole('button', { name: 'Read MDX' }).click()
    await expect(reply.getByLabel('File contents')).toHaveText('# Literal MDX\n\n<Component/>')
    await expect(reply.locator('.markdown-file')).toHaveCount(0)

    const workspaceButton = page.getByRole('button', { name: 'Workspace files' })
    const openWorkspace = async () => {
      if (!await workspaceButton.isVisible()) await page.getByLabel('Attachments', { exact: true }).click()
      await workspaceButton.click()
    }
    await openWorkspace()
    const workspace = page.getByRole('dialog', { name: 'Workspace files' })
    await workspace.getByRole('button', { name: 'File · README.MD' }).click()
    await expect(heading(workspace)).toBeVisible()
    await expectSharedMarkdown(doc(workspace))
    await doc(workspace).getByRole('button', { name: 'Design document' }).click()
    await expect(doc(workspace).getByRole('heading', { name: 'Linked design' })).toBeVisible()
    expect(fileReadCommands(fixture).filter(read => read.args[0] === linked)).toHaveLength(2)
    await doc(workspace).getByRole('button', { name: 'Back to README' }).click()
    await expect(doc(workspace).locator('mark[data-line="3"]')).toHaveText('[Design document](assets/design.markdown)')
    await doc(workspace).getByRole('button', { name: 'Close preview' }).first().click()
    await doc(workspace).getByRole('button', { name: 'Close preview' }).click()

    const header = file(workspace).locator(':scope > .text-block-heading')
    const expand = header.getByRole('button', { name: 'Expand Markdown preview' })
    await expand.click()
    const expanded = page.getByRole('dialog', { name: 'Expanded Markdown preview' })
    await expect(expanded.getByRole('heading', { name: 'Markdown README' })).toBeVisible()
    await expanded.getByRole('button', { name: 'Source', exact: true }).first().click()
    await expect(expanded.getByLabel('File contents', { exact: true })).toHaveJSProperty('textContent', text)
    await expanded.getByRole('button', { name: 'Copy complete file' }).click()
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'fileCopies'))).toEqual([text])
    expect(await expanded.evaluate(node => node.scrollWidth)).toBe(width)
    await page.keyboard.press('Escape')
    await expect(expand).toBeFocused()
    await workspace.getByRole('button', { name: 'File · notes.MdX' }).click()
    await workspace.getByRole('button', { name: 'Preview text' }).click()
    await expect(workspace.getByLabel('File contents')).toHaveText('# Literal MDX\n\n<Component/>')
    await expect(workspace.getByRole('button', { name: 'Preview', exact: true })).toHaveCount(0)
    await workspace.getByRole('button', { name: 'Close', exact: true }).click()
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    if (width < 768) await page.getByRole('button', { name: 'History & Attachments', exact: true }).click()
    await page.getByRole('checkbox', { name: 'Render math formulas in conversations' }).uncheck()
    await page.getByRole('checkbox', { name: 'Render Mermaid diagrams in conversations' }).uncheck()
    await page.getByRole('button', { name: 'Close settings', exact: true }).click()
    const closeThreads = page.getByRole('button', { name: 'Close threads', exact: true })
    if (width < 768 && await closeThreads.isVisible()) await closeThreads.click()
    await read.click()
    await expect(doc(conversationFile).locator('.markdown-math')).toHaveText('$x^2$')
    await expect(doc(conversationFile).locator('mjx-container')).toHaveCount(0)
    await openWorkspace()
    await workspace.getByRole('button', { name: 'File · README.MD' }).click()
    await expect(doc(workspace).locator('.markdown-math')).toHaveText('$x^2$')
    await expect(doc(workspace).locator('mjx-container')).toHaveCount(0)
    for (const preview of [doc(conversationFile), doc(workspace)]) {
      await expect(preview.getByLabel('mermaid code', { exact: true }).first()).toHaveText(flowchart)
      await expect(preview.getByLabel('mermaid code', { exact: true }).first()).toBeVisible()
      await expect(preview.locator('.mermaid-preview img')).toHaveCount(0)
    }
    await expect(doc(workspace).getByRole('img', { name: 'Colored shapes' }).first()).toBeVisible()
    await expect(page.locator('iframe.mermaid-renderer-frame')).toHaveCount(0)
  })
}

test('bounds Markdown file transfers and retires pending reads on replacement, close and Standby', {
  tag: ['@workspace', '@history', '@connection', '@markdown'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  const title = '# Large file\n\n```txt\n'
  const large = title + 'x'.repeat(256 * 1024) + '\n```\n'
  fixture.commands.contents.set('large.markdown', Buffer.from(large))
  fixture.commands.contents.set('huge.md', Buffer.alloc(10 * 1024 * 1024 + 1, 120))
  fixture.commands.contents.set('pending.md', Buffer.from('# Pending document'))
  fixture.setRecentItems([agent('[Large file link](large.markdown) · [Huge file link](huge.md) · [Pending file link](pending.md)')])
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (value: string) => {
      Reflect.set(window, 'largeFileCopy', value)
    } } })
  })
  await page.goto('/#/thread/alpha')
  const reply = page.locator('[data-type=agentMessage]')
  const clickLink = (name: string) => reply.getByRole('button', { name, exact: true }).click()
  const loaded = (root: Locator) => root.getByText(/Truncated preview/)
  const checkCap = async (root: Locator, name: string) => {
    await expect(loaded(root)).toBeVisible()
    const source = root.locator('.markdown-file > .text-block-heading').getByRole('button', { name: 'Source', exact: true })
    await source.click()
    const sourceSize = await root.getByLabel('File contents', { exact: true }).evaluate(node => ({
      length: node.textContent?.length, overflow: node.scrollWidth - node.clientWidth,
    }))
    expect(sourceSize.length).toBe(256 * 1024)
    expect(sourceSize.overflow).toBeGreaterThan(0)
    expect(fileReadCommands(fixture).filter(read => read.args[0] === `${alpha.cwd}/${name}` && read.args[1] === 'range')
      .at(-1)?.args.slice(1)).toEqual(['range', '0', String(256 * 1024)])
  }
  await clickLink('Large file link')
  const panel = reply.locator('.conversation-file').filter({ visible: true })
  await checkCap(panel, 'large.markdown')
  await panel.getByRole('button', { name: 'Copy complete file' }).click()
  await expect.poll(() => page.evaluate(expected => Reflect.get(window, 'largeFileCopy') === expected, large)).toBe(true)
  await panel.getByRole('button', { name: 'Close preview' }).click()
  await clickLink('Huge file link')
  await checkCap(panel, 'huge.md')
  await expect(panel.getByRole('button', { name: 'Copy complete file' })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Save original file' })).toHaveCount(0)
  await panel.getByRole('button', { name: 'Close preview' }).click()

  const pendingPath = `${alpha.cwd}/pending.md`
  const pendingReads = () => fileReadCommands(fixture).filter(read => read.args[0] === pendingPath && read.args[1] === 'range')
  const canceled = async (count: number) => {
    const id = pendingReads()[count - 1]?.id
    expect(id).toBeTruthy()
    await expect.poll(() => fixture.frames.some(frame => frame.method === 'command/exec/terminate' && frame.params?.processId === id)).toBe(true)
    fixture.commands.release()
    await expect(page.getByRole('heading', { name: 'Pending document' })).toHaveCount(0)
  }
  fixture.commands.holdRange('pending.md')
  await clickLink('Pending file link')
  await expect.poll(() => pendingReads().length).toBe(1)
  await enterStandbyFromSidebar(page)
  await canceled(1)
  await page.locator('#resume').click()
  await expect(reply.getByRole('button', { name: 'Pending file link' })).toHaveAttribute('aria-expanded', 'false')

  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Workspace files' }).click()
  const workspace = page.getByRole('dialog', { name: 'Workspace files' })
  const open = (name: string) => workspace.getByRole('button', { name: `File · ${name}`, exact: true }).click()
  fixture.commands.holdRange('pending.md')
  await open('pending.md')
  await expect.poll(() => pendingReads().length).toBe(2)
  await open('large.markdown')
  await canceled(2)
  await checkCap(workspace, 'large.markdown')
  const download = page.waitForEvent('download')
  await workspace.getByRole('button', { name: 'Download file' }).click()
  expect(await readFile(await (await download).path(), 'utf-8')).toBe(large)
  await open('huge.md')
  await checkCap(workspace, 'huge.md')
  await expect(workspace.getByRole('button', { name: 'Download file' })).toHaveCount(0)
  await expect(workspace.getByRole('button', { name: 'Copy complete file' })).toHaveCount(0)
  fixture.commands.holdRange('pending.md')
  await open('pending.md')
  await expect.poll(() => pendingReads().length).toBe(3)
  await workspace.getByRole('button', { name: 'Close', exact: true }).click()
  await canceled(3)
})

test('coalesces repeated file clicks and cancels at preview, operation group and thread boundaries', { tag: ['@markdown', '@workspace', '@history', '@threads'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  fixture.setRecentItems([
    agent('[image](pixel.png)'),
    { id: 'image-op', type: 'imageView', path: '/artifacts/pixel.png' },
  ])
  const reads = () => fixture.frames.filter(frame => frame.method === 'command/exec'
    && (frame.params?.command as string[])[4]?.endsWith('/pixel.png')).length
  const cancellations = () => fixture.frames.filter(frame => frame.method === 'command/exec/terminate').length
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  const inline = page.getByRole('button', { name: 'image', exact: true })
  fixture.commands.holdDownload('pixel.png')
  await inline.dblclick()
  await expect.poll(reads).toBe(1)
  await expect(inline).toHaveAttribute('aria-expanded', 'true')
  await page.getByRole('button', { name: 'Close preview' }).click()
  await expect.poll(cancellations).toBe(1)
  fixture.commands.release()
  await expect(inline).toHaveAttribute('aria-expanded', 'false')

  const imageAction = page.getByRole('button', { name: 'Show current image' })
  fixture.commands.holdDownload('pixel.png')
  await imageAction.click()
  await expect.poll(reads).toBe(2)
  fixture.notify('item/completed', {
    threadId: 'alpha', turnId: 'recent', item: { id: 'other-op', type: 'sleep', durationMs: 12 },
  })
  const group = page.locator('.operation-group')
  await expect(group).toHaveJSProperty('open', true)
  await expect(group.getByRole('button', { name: 'Show current image' })).toHaveAttribute('aria-expanded', 'true')
  await group.locator('summary').click()
  await expect.poll(cancellations).toBe(2)
  fixture.commands.release()
  await group.locator('summary').click()
  await expect(group.getByRole('button', { name: 'Show current image' })).toHaveAttribute('aria-expanded', 'false')

  fixture.commands.holdDownload('pixel.png')
  await inline.click()
  await expect.poll(reads).toBe(3)
  await page.getByRole('link', { name: /Beta/ }).click()
  await expect.poll(cancellations).toBe(3)
  fixture.commands.release()
  await expect(inline).toHaveCount(0)

  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(inline).toHaveAttribute('aria-expanded', 'false')
  fixture.commands.holdDownload('pixel.png')
  await inline.click()
  await expect.poll(reads).toBe(4)
  await fixture.sockets.at(-1)!.close({ code: 1011, reason: 'fixture disconnect' })
  await expect(inline).toHaveAttribute('aria-expanded', 'false')
  fixture.commands.release()
  await expect(page.locator('.conversation-file img')).toHaveCount(0)
})

async function enterStandbyFromSidebar(page: Page) {
  const open = page.locator('#show-threads[aria-expanded="false"]')
  if (await open.isVisible()) await open.click()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Standby', exact: true }).click()
}

for (const width of [1280, 390]) {
  test(`enters Standby from the sidebar, opens a new tab and resumes at ${width}px`, { tag: ['@connection', '@threads', '@composer', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 720 })
    await installFixture(context)
    await context.addInitScript(() => {
      // Capture the launch URL before the app restores and writes its thread route.
      Object.defineProperty(window, 'initialUrl', { value: location.href })
    })
    await page.goto('/codex-webui-v2/?profile=before#/thread/alpha')
    const message = page.getByRole('textbox', { name: 'Message' })
    await expect(message).toBeEnabled()
    const closeThreads = page.getByRole('button', { name: 'Close threads' })
    if (width >= 768) await closeThreads.click()
    const standbyButtons = { name: 'Standby', exact: true }
    await expect(page.locator('main').getByRole('button', standbyButtons)).toHaveCount(0)
    await message.fill('Draft from expanded input')
    await page.getByRole('button', { name: 'Expand message input' }).click()
    await expect(page.getByRole('button', { name: 'Exit expanded input' })).toBeVisible()
    await expect(page.getByRole('button', standbyButtons)).toHaveCount(0)
    await page.getByRole('form', { name: 'Composer' }).getByRole('button', { name: 'Threads', exact: true }).click()
    await expect(page.locator('#expand-composer')).toHaveAttribute('aria-expanded', 'false')
    const menu = await openSidebarOptions(page)
    const standby = menu.getByRole('button', { name: 'Standby', exact: true })
    const icon = standby.locator('.ui-icon')
    await expect(standby).toBeVisible()
    await expect(standby).toHaveAccessibleName('Standby')
    await expect(icon).toHaveAttribute('aria-hidden', 'true')
    await expect(icon).toHaveCSS('mask-image', iconPath('zzz'))
    const svg = await page.request.get(await maskIconUrl(icon))
    expect(svg.ok()).toBe(true)
    expect(await svg.text()).toContain('<path d="M4 12h6l-6 8h6" />')

    await standby.press('Enter')
    const resume = page.getByRole('button', { name: 'Resume' })
    const openNewTab = page.getByRole('button', { name: 'Open in new tab' })
    await expect(resume).toBeVisible()
    await expect(resume).toBeFocused()
    await expect(page.getByRole('button')).toHaveText(['Resume', 'Open in new tab'])

    const launchUrl = new URL('/codex-webui-v2/?profile=a&label=before%23after', page.url()).href
    const standbyUrl = launchUrl + '#/thread/alpha'
    await page.evaluate(url => history.replaceState(history.state, '', url), standbyUrl)
    await page.keyboard.press('Tab')
    await expect(openNewTab).toBeFocused()
    const newPage = context.waitForEvent('page')
    await page.keyboard.press('Enter')
    const tab = await newPage
    await expect(tab.locator('.layout')).toBeVisible()
    expect(await tab.evaluate(() => Reflect.get(window, 'initialUrl'))).toBe(launchUrl)
    expect(await tab.evaluate(() => window.opener === null)).toBe(true)
    await expect(page).toHaveURL(standbyUrl)
    await expect(page.getByRole('region', { name: 'Standby' })).toBeVisible()
    await expect(page.locator('.layout')).toBeHidden()
    await tab.close()

    await resume.press('Enter')
    await expect(page.getByRole('region', { name: 'Standby' })).toBeHidden()
    await expect(page).toHaveURL(standbyUrl)
    await expect(menu).toBeHidden()
    await expect(page.getByRole('button', { name: 'Sidebar options', exact: true })).toBeFocused()
    if (width < 768) await closeThreads.click()
    await expect(page.getByLabel('Conversation history')).toBeVisible()
    await expect(message).toHaveValue('Draft from expanded input')
  })

  test(`freezes both views during standby and restores live state at ${width}px`, { tag: ['@connection', '@history', '@notifications', '@threads', '@composer', '@mobile', '@approvals-subagents'] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 })
    await page.emulateMedia({ colorScheme: 'light' })
    const fixture = await installFixture(page)
    const history = Array.from({ length: 40 }, (_, index) => 'Saved paragraph ' + index).join('\n\n')
    fixture.setRecentItems([{ ...agent(history), id: 'saved-response' }])
    await page.goto('/#/thread/alpha')
    const draft = page.locator('#draft')
    await expect(draft).toBeEnabled()
    await expect(page.locator('#timeline')).toContainText('Saved paragraph 39')
    await draft.fill('My unfinished message')
    const scroll = page.locator('#scroll')
    await scroll.evaluate(node => { node.scrollTop = 160 })
    const readingTop = await scroll.evaluate(node => node.scrollTop)
    expect(readingTop).toBeGreaterThan(0)
    await enterStandbyFromSidebar(page)
    const resume = page.getByRole('button', { name: 'Resume' })
    await expect(resume).toBeFocused()
    await expect(page.getByRole('button')).toHaveText(['Resume', 'Open in new tab'])
    const quietFrames = structuredClone(fixture.frames)
    await resume.click()
    await enterStandbyFromSidebar(page)
    expect(fixture.frames).toEqual(quietFrames)
    const mutations = await page.evaluateHandle(() => {
      const records: MutationRecord[] = []
      const observer = new MutationObserver(batch => records.push(...batch))
      for (const selector of ['.layout', '#standby-screen', 'dialog']) {
        for (const node of document.querySelectorAll(selector)) {
          observer.observe(node, { subtree: true, attributes: true, childList: true, characterData: true })
        }
      }
      return { records, observer }
    })
    const live = { threadId: 'alpha', turnId: 'standby-live' }
    fixture.notify('turn/started', { threadId: live.threadId, turn: turn(live.turnId, 'inProgress') })
    fixture.notify('item/agentMessage/delta', { ...live, itemId: 'response', delta: 'Streamed during standby' })
    fixture.notify('turn/completed', {
      threadId: live.threadId, turn: turn(live.turnId, 'completed', [agent('Streamed during standby')]),
    })
    fixture.request('standby-approval', 'item/commandExecution/requestApproval', {
      ...live, turnId: 'approval-turn', itemId: 'cmd', command: 'echo standby',
    })
    fixture.request('standby-question', 'item/tool/requestUserInput', {
      ...live, turnId: 'question-turn', itemId: 'question', isBlocking: true,
      questions: [{ id: 'q', header: 'Standby question', question: 'Continue?', options: null, isOther: false, isSecret: false }],
    })
    fixture.notify('thread/name/updated', { threadId: 'alpha', threadName: 'Updated during standby' })
    await expectFavicon(page, 'light-notification')
    await page.setViewportSize({ width: width === 390 ? 850 : 390, height: 720 })
    await page.setViewportSize({ width, height: 720 })
    expect(await mutations.evaluate(({ records, observer }) => {
      const count = records.length + observer.takeRecords().length
      observer.disconnect()
      return count
    })).toBe(0)

    // Native events can trigger metadata-only reads independently of the toggle.
    const operationFrames = () => fixture.frames.filter(frame =>
      frame.method !== 'thread/read' || frame.params?.includeTurns !== false)
    const beforeResume = structuredClone(operationFrames())
    await resume.click()
    await expect(page.locator('#title')).toHaveText('Updated during standby')
    await expect(page.locator('#timeline').getByText('Streamed during standby', { exact: true })).toHaveCount(1)
    await expect(page.locator('#user-input-summary')).toHaveText('1 pending question request')
    await expect(page.locator('#approval-summary-request')).toHaveText('1 pending · Command approval')
    await expect(draft).toHaveValue('My unfinished message')
    await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBe(readingTop)
    await expectFavicon(page, 'light')
    expect(operationFrames()).toEqual(beforeResume)
    const questionDialog = page.locator('#user-input-dialog')
    const approvalDialog = page.locator('#approval-dialog')
    await expect(questionDialog).toBeVisible()
    await expect(approvalDialog).toBeHidden()
    await questionDialog.getByRole('button', { name: 'Close' }).click()
    await approvalDialog.getByRole('button', { name: 'Close' }).click()

    await scroll.evaluate(node => { node.scrollTop = node.scrollHeight })
    await enterStandbyFromSidebar(page)
    fixture.notify('turn/completed', {
      threadId: live.threadId, turn: turn('standby-later', 'completed', [agent('Latest response '.repeat(100))]),
    })
    await expectFavicon(page, 'light-notification')
    const afterLatest = structuredClone(operationFrames())
    await resume.click()
    await expect.poll(() => scroll.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1)
    expect(fixture.sockets).toHaveLength(1)
    expect(operationFrames()).toEqual(afterLatest)
    expect(fixture.responses.size).toBe(0)

    await enterStandbyFromSidebar(page)
    await fixture.sockets[0].close({ code: 1011 })
    await expectFavicon(page, 'light')
    await resume.click()
    await expect(page.locator('#status')).toHaveAttribute('data-state', 'disconnected')
    expect(fixture.sockets).toHaveLength(1)
    await expect(draft).toHaveValue('My unfinished message')
    await enterStandbyFromSidebar(page)
    await page.reload()
    await expect(resume).toBeHidden()
    await expect(draft).toHaveValue('My unfinished message')
  })
}

for (const width of [1280, 390]) {
  test(`automatically reviews selected-thread requests at ${width}px`, { tag: ['@approvals-subagents', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    const fixture = await installFixture(page)
    await page.goto('/#/thread/alpha')
    await expect(page.getByText('Recent history')).toBeVisible()
    const approval = page.locator('#approval-dialog')
    const questions = page.locator('#user-input-dialog')
    const count = page.locator('#user-input-summary')
    const sidebarQuestions = page.locator('#sidebar-questions')
    const requestApproval = (id: string, threadId = 'alpha') =>
      fixture.request(id, 'item/commandExecution/requestApproval', {
        threadId, turnId: id, itemId: 'command', command: 'echo ' + id,
      })
    const requestQuestion = (id: string, threadId = 'alpha') =>
      fixture.request(id, 'item/tool/requestUserInput', {
        threadId, turnId: id, itemId: 'question', isBlocking: true,
        questions: [{ id: 'q', header: id, question: 'Continue?', options: null, isOther: false, isSecret: false }],
      })
    const resolve = (requestId: string, threadId = 'alpha') =>
      fixture.notify('serverRequest/resolved', { requestId, threadId })

    requestApproval('other-approval', 'beta')
    requestQuestion('other-question', 'beta')
    await expect(page.locator('#threads [data-thread-id=beta]').getByAltText('Waiting for input')).toBeAttached()
    await expect(count).toBeHidden()
    await expect(sidebarQuestions).toHaveJSProperty('hidden', true)
    await expect(approval).toBeHidden()
    await expect(questions).toBeHidden()

    requestQuestion('current-question')
    await expect(questions).toBeVisible()
    await expect(count).toHaveText('1 pending question request')
    await expect(sidebarQuestions).toHaveJSProperty('hidden', false)
    await expect(questions.locator('.user-input-request')).toHaveCount(1)
    const answer = questions.getByRole('group', { name: 'current-question' }).getByLabel('Your answer')
    await expect(questions.locator('.user-input-request').first()).toContainText('current-question')
    await expect(answer).toBeInViewport()
    await answer.fill('Keep my unfinished answer')
    requestApproval('expired-approval')
    requestApproval('current-approval')
    resolve('expired-approval')
    await expect(page.locator('#approval-summary-request')).toHaveText('2 pending · Command approval')
    await expect(approval).toBeHidden()
    await expect(answer).toHaveValue('Keep my unfinished answer')
    await expect(answer).toBeFocused()
    await questions.getByRole('button', { name: 'Close' }).click()
    await expect(approval).toBeVisible()
    await expect(approval.getByLabel('Approval details')).toHaveText('echo current-approval')
    await approval.getByRole('button', { name: 'Close' }).click()
    fixture.notify('thread/name/updated', { threadId: 'alpha', threadName: 'Alpha updated' })
    await expect(page.getByRole('heading', { name: 'Alpha updated', exact: true })).toBeVisible()
    await expect(approval).toBeHidden()
    await expect(questions).toBeHidden()
    expect(fixture.responses.size).toBe(0)
    if (width >= 768) {
      const card = page.locator('#approvals article').filter({ hasText: 'echo current-approval' })
      await card.getByRole('button', { name: 'Review approval' }).click()
      await expect(approval.getByRole('radio', { name: 'Decline' })).toBeEnabled()
      await approval.getByRole('button', { name: 'Close' }).click()
    }

    if (width < 768) await page.getByRole('button', { name: 'Threads', exact: true }).click()
    await page.locator('#threads [data-thread-id=beta]').click()
    await expect(questions).toBeVisible()
    await expect(questions.getByRole('heading', { name: /Beta/ })).toBeFocused()
    await expect(questions.locator('.user-input-request')).toHaveCount(1)
    await expect(count).toHaveText('1 pending question request')
    await expect(approval).toBeHidden()
    await questions.getByRole('button', { name: 'Close' }).click()
    await expect(approval.getByLabel('Approval details')).toHaveText('echo other-approval')
    await approval.getByRole('button', { name: 'Close' }).click()
    expect(fixture.responses.size).toBe(0)

    if (width < 768) await page.getByRole('button', { name: 'Threads', exact: true }).click()
    await expect(sidebarQuestions).toBeVisible()
    await sidebarQuestions.click()
    await expect(questions.getByRole('group', { name: 'other-question' })).toBeVisible()
    resolve('other-question', 'beta')
    await expect(questions).toBeHidden()
    await expect(count).toBeHidden()
    await expect(sidebarQuestions).toBeHidden()
    resolve('other-approval', 'beta')
    await page.locator('#threads [data-thread-id=alpha]').click()
    await expect(questions).toBeVisible()
    await expect(answer).toHaveValue('Keep my unfinished answer')
    await questions.getByRole('button', { name: 'Close' }).click()
    await expect(approval.getByLabel('Approval details')).toHaveText('echo current-approval')
    expect(fixture.responses.size).toBe(0)
  })
}

test('hides the question controls with no open thread or while composing a New thread', { tag: ['@approvals-subagents', '@threads'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Recent history')).toBeVisible()
  await (await openSidebarOptions(page)).getByRole('link', { name: 'New thread', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeVisible()
  fixture.request('new-screen-approval', 'item/commandExecution/requestApproval', {
    threadId: 'alpha', turnId: 'turn', itemId: 'command', command: 'echo waiting',
  })
  fixture.request('new-screen-question', 'item/tool/requestUserInput', {
    threadId: 'alpha', turnId: 'turn', itemId: 'question', isBlocking: true,
    questions: [{ id: 'q', header: 'Pending on Alpha', question: 'Continue?', options: null, isOther: false, isSecret: false }],
  })
  await expect(page.locator('#approval-summary-request')).toHaveText('1 pending · Command approval')
  await expect(page.locator('#threads [data-thread-id=alpha]').getByAltText('Waiting for input')).toBeVisible()
  const count = page.locator('#user-input-summary')
  const sidebarQuestions = page.locator('#sidebar-questions')
  const questions = page.locator('#user-input-dialog')
  const approval = page.locator('#approval-dialog')
  await expect(count).toBeHidden()
  await expect(sidebarQuestions).toBeHidden()
  await expect(questions).toBeHidden()
  await expect(approval).toBeHidden()
  await page.goBack()
  await expect(questions.getByRole('group', { name: 'Pending on Alpha' })).toBeVisible()
  await expect(count).toHaveText('1 pending question request')
  await questions.getByRole('button', { name: 'Close' }).click()
  await expect(approval.getByLabel('Approval details')).toHaveText('echo waiting')
  await approval.getByRole('button', { name: 'Close' }).click()
  await count.click()
  await expect(questions.getByRole('group', { name: 'Pending on Alpha' })).toBeVisible()
  await page.evaluate(() => { location.hash = '#/' })
  await expect(page).toHaveURL(/#\/$/)
  await expect(count).toBeHidden()
  await expect(sidebarQuestions).toBeHidden()
  await expect(questions).toBeHidden()
  expect(fixture.responses.size).toBe(0)
})

test('discards auto-displayed requests when the connection is replaced', { tag: ['@approvals-subagents', '@connection'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/#/thread/alpha')
  await expect(page.getByText('Recent history')).toBeVisible()
  fixture.request('before-reconnect', 'item/tool/requestUserInput', {
    threadId: 'alpha', turnId: 'turn', itemId: 'question', isBlocking: true,
    questions: [{ id: 'q', header: 'Old question', question: 'Continue?', options: null, isOther: false, isSecret: false }],
  })
  const questions = page.locator('#user-input-dialog')
  await expect(questions).toBeVisible()
  await fixture.sockets[0].close({ code: 1011 })
  await expect(questions).toBeHidden()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'connected')
  await expect(page.locator('#user-input-summary')).toBeHidden()
  await expect(questions).toBeHidden()
  expect(fixture.responses.size).toBe(0)
})

test('defers a Markdown upgrade that finishes during standby', { tag: ['@markdown', '@history'] }, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRecentItems([agent('Waiting for **Markdown**')])
  const release = Promise.withResolvers<void>()
  await page.route(markedUrl, async route => {
    await release.promise
    await route.fulfill({ headers: markedHeaders, body: await markedBrowserBuild() })
  })
  await page.goto('/#/thread/alpha')
  const message = page.locator('#timeline .markdown')
  await expect(message).toHaveText('Waiting for **Markdown**')
  await enterStandbyFromSidebar(page)
  const changes = await message.evaluateHandle(node => {
    const records: MutationRecord[] = []
    const observer = new MutationObserver(batch => records.push(...batch))
    observer.observe(node, { subtree: true, childList: true, attributes: true, characterData: true })
    return { records, observer }
  })
  release.resolve()
  await page.waitForFunction(() => 'marked' in window)
  expect(await changes.evaluate(({ records, observer }) => {
    const count = records.length + observer.takeRecords().length
    observer.disconnect()
    return count
  })).toBe(0)
  await expect(message).toHaveText('Waiting for **Markdown**')
  await page.getByRole('button', { name: 'Resume' }).click()
  await expect(message.locator('strong')).toHaveText('Markdown')
})

test('restores the same reading paragraph when the viewport narrows during standby', { tag: ['@history', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const fixture = await installFixture(page)
  const paragraph = 'A long conversation paragraph that wraps at different viewport widths. '.repeat(5)
  fixture.setRecentItems([agent(Array.from({ length: 38 }, (_, index) => `Paragraph ${index}. ${paragraph}`).join('\n\n'))])
  await page.goto('/#/thread/alpha')
  const anchor = page.locator('#timeline .markdown p').filter({ hasText: /^Paragraph 14\./ })
  await expect(anchor).toBeAttached()
  const position = await anchor.evaluate(node => {
    const scroll = node.closest('#scroll')!
    const offset = () => node.getBoundingClientRect().top - scroll.getBoundingClientRect().top
    scroll.scrollTop += offset() + 12
    return offset()
  })
  expect(position).toBeLessThan(0)
  await enterStandbyFromSidebar(page)
  await page.setViewportSize({ width: 390, height: 720 })
  await page.getByRole('button', { name: 'Resume' }).click()
  await expect(page.getByRole('heading', { name: 'Alpha', exact: true })).toBeFocused()
  await expect(anchor).toBeInViewport()
  await expect.poll(() => anchor.evaluate((node, original) =>
    Math.abs(node.getBoundingClientRect().top - node.closest('#scroll')!.getBoundingClientRect().top - original), position,
  )).toBeLessThanOrEqual(1)
})

for (const width of [1280, 390]) {
  test(`shares the target-bound thread menu and management flow at ${width}px`, { tag: ['@threads', '@approvals-subagents', '@protocol', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    const fixture = await installFixture(page, '**/codex/ws', false, true)
    fixture.useNativeSidebar()
    fixture.setThreadMetadata('beta', { parentThreadId: 'gamma', forkedFromId: 'alpha',
      section: { id: 'custom-section', name: 'Custom', appearance: null } })
    fixture.setDescendants('beta', [
      { ...beta, id: 'child-b', parentThreadId: 'beta', source: { subAgent: { thread_spawn: { agent_path: '/root/b' } } } },
      { ...beta, id: 'nested-b', parentThreadId: 'child-b', source: { subAgent: { thread_spawn: { agent_path: '/root/b/nested' } } } },
    ])
    await page.goto('/#/thread/alpha')
    const header = page.getByRole('button', { name: 'Conversation actions', exact: true })
    const menu = page.locator('#thread-menu')
    const related = menu.getByRole('menu', { name: 'Related threads', exact: true })
    const item = (name: string) => menu.getByRole('menuitem', { name, exact: true })
    const dialog = page.locator('#thread-actions-dialog')
    const inView = async (panel = menu) => {
      const box = (await panel.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(8)
      expect(box.y).toBeGreaterThanOrEqual(8)
      expect(box.x + box.width).toBeLessThanOrEqual(width - 8)
      expect(box.y + box.height).toBeLessThanOrEqual(752)
      return box
    }
    const expectMain = async ({ pinned = false, archived = false, unread = false } = {}) => {
      const expected = [
        ['Related threads', 'git-fork'], ['Rename', 'pencil'],
        pinned ? ['Unpin', 'pinned-off'] : ['Pin', 'pin'],
        archived ? ['Restore', 'archive-off'] : ['Archive', 'archive'],
        unread ? ['Mark as read', 'mail-opened'] : ['Mark as unread', 'mail'],
        ['Properties', 'info-circle'],
      ]
      const buttons = menu.locator(':scope > [role=menuitem]')
      await expect(buttons).toHaveText(expected.map(([name]) => name))
      await Promise.all(expected.map(async ([name, icon]) => {
        const artwork = item(name).locator(':scope > .ui-icon').first()
        await expect(artwork).toBeVisible()
        await expect(artwork).toHaveAttribute('aria-hidden', 'true')
        await expect(artwork).toHaveCSS('mask-image', iconPath(icon))
        await expect(item(name).locator(':scope > .ui-icon')).toHaveCount(name === 'Related threads' ? 2 : 1)
      }))
      const arrow = item('Related threads').locator('.icon-menu-forward')
      await expect(arrow).toHaveAttribute('aria-hidden', 'true')
      await expect(arrow).toHaveCSS('mask-image', iconPath('chevron-down'))
      const metrics = await buttons.evaluateAll(nodes => nodes.map(node => {
        const style = getComputedStyle(node)
        const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
        const range = document.createRange()
        range.selectNode([...node.childNodes].find(child => child.nodeType === Node.TEXT_NODE)!)
        const label = range.getBoundingClientRect()
        const icons = [...node.querySelectorAll('.ui-icon')].map(icon => icon.getBoundingClientRect())
        const row = node.getBoundingClientRect()
        return {
          width: padding + label.width + icons.reduce((total, icon) => total + icon.width + parseFloat(style.columnGap), 0),
          labelLeft: label.left, labelRight: label.right, iconRight: icons[0].right,
          height: row.height, arrowLeft: icons[1]?.left,
          arrowInset: icons[1] ? row.right - icons[1].right - parseFloat(style.paddingRight) : undefined,
        }
      }))
      for (const row of metrics) {
        expect(row.labelLeft).toBeCloseTo(metrics[0].labelLeft, 1)
        expect(row.iconRight).toBeLessThan(row.labelLeft)
        if (width < 768) expect(row.height).toBeGreaterThanOrEqual(44)
      }
      expect(metrics[0].arrowLeft).toBeGreaterThan(metrics[0].labelRight)
      expect(metrics[0].arrowInset).toBeCloseTo(0, 1)
      const frame = await menu.evaluate(node => {
        const style = getComputedStyle(node)
        return parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
          + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth)
      })
      const box = await inView()
      expect(box.width).toBeCloseTo(Math.max(...metrics.map(row => row.width)) + frame, 1)
      return box
    }
    const expectRelatedWidth = async () => {
      const box = await inView(width < 768 ? menu : related)
      const rem = await page.locator('html').evaluate(node => parseFloat(getComputedStyle(node).fontSize))
      expect(box.width).toBeCloseTo(Math.min(19 * rem, width - 16), 1)
    }
    await header.click()
    const headerMain = await expectMain()
    await expect(page.locator('#fork-thread, #fork-thread-menu, #show-subagents, #fork-source, #back-to-parent')).toHaveCount(0)
    await item('Related threads').press('ArrowRight')
    await expect(related.getByRole('status')).toHaveText('No related threads.')
    await expectRelatedWidth()
    if (width < 768) {
      await expect(item('Rename')).toBeHidden()
      const back = related.getByRole('menuitem', { name: 'Back', exact: true })
      await expect(back).toBeFocused()
      expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      await back.click()
      await expect(item('Related threads')).toBeFocused()
      expect((await expectMain()).width).toBe(headerMain.width)
      await item('Related threads').press('Enter')
    } else {
      await expect(related).toBeFocused()
      await page.keyboard.press('ArrowLeft')
      await expect(related).toBeHidden()
      await expect(item('Related threads')).toBeFocused()
    }
    await page.keyboard.press('Escape')
    await expect(header).toBeFocused()
    await header.press('Enter')
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await expect(dialog.getByRole('heading')).toHaveText('Alpha')
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()

    await header.evaluate(node => { Object.assign(node.style, { position: 'fixed', right: '0', bottom: '0', zIndex: '1000' }) })
    await header.click()
    const origin = (await header.boundingBox())!
    const bounds = await inView()
    expect(bounds.x + bounds.width).toBeCloseTo(width - 8, 1)
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(origin.y)
    await item('Related threads').click()
    await expectRelatedWidth()
    if (width < 768) {
      await page.keyboard.press('ArrowLeft')
      await expect(related).toBeHidden()
      await expect(item('Related threads')).toBeFocused()
      expect((await expectMain()).width).toBe(headerMain.width)
    }
    await page.keyboard.press('Escape')
    await expect(header).toBeFocused()
    await header.evaluate(node => node.removeAttribute('style'))

    if (width < 768) await page.getByRole('button', { name: 'Threads', exact: true }).click()
    await page.getByRole('button', { name: 'More threads', exact: true }).click()
    const row = page.locator('[data-action-thread=beta]')
    const openRow = async () => { await row.click(); await expect(page).toHaveURL(/#\/thread\/alpha$/) }
    const loading = fixture.holdThreadPage(params => params.ancestorThreadId === 'beta')
    await row.evaluate(node => { Object.assign(node.style, { position: 'fixed', left: '0', top: '0', zIndex: '1000' }) })
    await openRow()
    expect((await expectMain()).x).toBeCloseTo(8, 1)
    await page.keyboard.press('Escape')
    await expect(row).toBeFocused()
    await row.evaluate(node => node.removeAttribute('style'))
    await openRow()
    await item('Related threads').click()
    await expect(related.getByRole('status')).toHaveText('Loading related threads…')
    await expectRelatedWidth()
    await expect(related.locator('a')).toHaveText(['Back to parent', 'Source conversation'])
    await expect(related.locator('a').first()).toHaveAttribute('href', '#/thread/gamma')
    loading(true)
    await expect(related.getByRole('status')).toHaveText('Could not load related threads.')
    await expect(related.locator('a').first()).toBeEnabled()
    await related.getByRole('menuitem', { name: 'Retry loading related threads' }).click()
    await expect(related.locator('a > span')).toHaveText(['Back to parent', 'Source conversation', '/root/b', '/root/b/nested'])
    await expect.poll(() => fixture.frames.filter(frame => frame.method === 'thread/list' && frame.params?.ancestorThreadId).map(frame => frame.params?.ancestorThreadId))
      .toEqual(width < 768 ? ['alpha', 'alpha', 'alpha', 'beta', 'beta'] : ['alpha', 'alpha', 'beta', 'beta'])
    if (width < 768) {
      await related.getByRole('menuitem', { name: 'Source conversation', exact: true }).click()
      await expect(page).toHaveURL(/#\/thread\/alpha$/)
      await expect(page.locator('.layout')).toHaveAttribute('data-sidebar', 'closed')
      await expect(page.locator('#title')).toHaveText('Alpha')
      await page.getByRole('button', { name: 'Threads', exact: true }).click()
      await openRow()
      await item('Related threads').click()
    }
    await related.locator('a[href="#/thread/child-b"]').click()
    await expect(page).toHaveURL(/#\/thread\/child-b$/)
    await page.goBack()
    await expect(page.locator('#title')).toHaveText('Alpha')
    if (width < 768) await page.getByRole('button', { name: 'Threads', exact: true }).click()
    await openRow()
    await item('Rename').click()
    const name = dialog.getByLabel('Thread name')
    await expect(name).toHaveValue('Beta')
    expect(await name.evaluate((node: HTMLInputElement) => [node.selectionStart, node.selectionEnd])).toEqual([0, 4])
    await name.fill('Beta renamed')
    await dialog.getByRole('button', { name: 'Save name' }).click()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(page.locator('#title')).toHaveText('Alpha')
    expect(fixture.frames.filter(frame => frame.method === 'thread/name/set').map(frame => frame.params?.threadId)).toEqual(['beta'])
    await openRow()
    await item('Mark as unread').click()
    await openRow()
    await expectMain({ unread: true })
    await item('Mark as read').click()
    expect(fixture.frames.filter(frame => frame.method === 'thread/readState/update' && frame.params?.threadId === 'beta').map(frame => frame.params?.operation))
      .toEqual([{ type: 'unread' }, { type: 'read' }])
    await openRow()
    await item('Properties').click()
    await expect(dialog.getByRole('heading')).toHaveText('Beta renamed')
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await openRow()
    await item('Pin').click()
    await expect(dialog).toContainText('replaces this conversation’s current section')
    expect(fixture.frames.filter(frame => frame.method === 'thread/section/move')).toHaveLength(0)
    await dialog.getByRole('button', { name: 'Pin', exact: true }).click()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await openRow()
    await expectMain({ pinned: true })
    await item('Archive').click()
    expect(fixture.frames.filter(frame => frame.method === 'thread/archive')).toHaveLength(0)
    await expect(dialog).toContainText('Their history remains available')
    await dialog.getByRole('button', { name: 'Archive', exact: true }).click()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    expect(fixture.frames.filter(frame => frame.method === 'thread/archive').map(frame => frame.params?.threadId)).toEqual(['beta'])
    await expect(page).toHaveURL(/#\/thread\/alpha$/)
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
    await page.getByRole('button', { name: 'Archived conversations', exact: true }).click()
    await openRow()
    await expectMain({ pinned: true, archived: true })
    await item('Restore').click()
    expect(fixture.frames.filter(frame => frame.method === 'thread/unarchive').map(frame => frame.params?.threadId)).toEqual(['beta'])

    await page.getByRole('button', { name: 'Back to threads', exact: true }).click()
    if (width < 768) await page.getByRole('button', { name: 'Close threads', exact: true }).click()
    await header.click()
    await item('Mark as unread').click()
    await header.click()
    await expectMain({ unread: true })
    await item('Mark as read').click()
    await header.click()
    await item('Pin').click()
    await header.click()
    await expectMain({ pinned: true })
    await item('Unpin').click()
    await header.click()
    await item('Archive').click()
    await dialog.getByRole('button', { name: 'Archive', exact: true }).click()
    await expect(dialog.getByRole('button', { name: 'Restore', exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await header.click()
    await expectMain({ archived: true })
    await item('Restore').click()
    await expect(page).toHaveURL(/#\/thread\/alpha$/)
  })
}

test('retires related fetches on row and endpoint changes without navigating the displayed thread', { tag: ['@threads', '@approvals-subagents', '@connection', '@protocol'] }, async ({ page }) => {
  const fixture = await installFixture(page, '**/codex/ws', false, true)
  fixture.useNativeSidebar()
  fixture.setDescendants('beta', [{ ...beta, id: 'retired-child' }])
  const remote = 'wss://menu-target.example.test/codex/ws'
  await installFixture(page, remote, true, true)
  await page.goto('/#/thread/alpha')
  await page.getByRole('button', { name: 'More threads', exact: true }).click()
  const menu = page.locator('#thread-menu')
  const rowB = page.locator('[data-action-thread=beta]')
  const old = fixture.holdThreadPage(params => params.ancestorThreadId === 'beta')
  await rowB.click()
  await menu.getByRole('menuitem', { name: 'Related threads', exact: true }).click()
  await expect(menu.getByRole('status')).toHaveText('Loading related threads…')
  await page.locator('[data-action-thread=alpha]').click()
  await menu.getByRole('menuitem', { name: 'Related threads', exact: true }).click()
  await expect(menu.getByRole('status')).toHaveText('No related threads.')
  old()
  await expect(menu.locator('a')).toHaveCount(0)
  await expect(page).toHaveURL(/#\/thread\/alpha$/)
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-action-thread=alpha]')).toBeFocused()
  const late = fixture.holdThreadPage(params => params.ancestorThreadId === 'beta')
  await rowB.click()
  await menu.getByRole('menuitem', { name: 'Related threads', exact: true }).click()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await expect(menu).toBeHidden()
  await page.getByLabel('WebSocket URL').fill(remote)
  await page.getByRole('button', { name: 'Save and connect' }).click()
  late()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await expect(menu).toBeHidden()
  await page.locator('[data-thread-id=alpha]').click()
  await page.getByRole('button', { name: 'Conversation actions' }).click()
  await menu.getByRole('menuitem', { name: 'Related threads', exact: true }).click()
  await expect(menu.locator('a')).toHaveCount(0)
  await expect(menu.getByRole('status')).toHaveText('No related threads.')
})

test('keeps menu items reachable in short viewports and after the trigger moves offscreen', { tag: ['@threads', '@approvals-subagents'] }, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 190 })
  await installFixture(page, '**/codex/ws', false, true)
  await page.goto('/#/thread/alpha')
  const trigger = page.getByRole('button', { name: 'Conversation actions', exact: true })
  await trigger.click()
  const menu = page.locator('#thread-menu')
  const properties = menu.getByRole('menuitem', { name: 'Properties', exact: true })
  await page.keyboard.press('End')
  await expect(properties).toBeFocused()
  await expect(properties).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Enter')
  await expect(page.locator('#thread-actions-dialog')).toBeVisible()
  await page.locator('#thread-actions-dialog').getByRole('button', { name: 'Close', exact: true }).click()
  await page.setViewportSize({ width: 1280, height: 760 })
  await trigger.click()
  for (const top of [-100, 900]) {
    await trigger.evaluate((node, top) => {
      Object.assign(node.style, { position: 'fixed', top: `${top}px`, right: '8px' })
      window.dispatchEvent(new Event('scroll'))
    }, top)
    const bounds = (await menu.boundingBox())!
    expect(bounds.y).toBeGreaterThanOrEqual(8)
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(752)
  }
})

for (const width of [1280, 390]) {
  for (const count of [1, 30]) test(`keeps known related links clickable across ${count} descendants loading at ${width}px`, { tag: ['@threads', '@approvals-subagents', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    const fixture = await installFixture(page, '**/codex/ws', false, true)
    fixture.useNativeSidebar()
    fixture.setThreadMetadata('alpha', { parentThreadId: 'beta' })
    fixture.setDescendants('alpha', Array.from({ length: count }, (_, index) => ({
      ...beta, id: index ? `known-child-${index}` : 'known-child', parentThreadId: 'alpha',
    })))
    const release = fixture.holdThreadPage(params => params.ancestorThreadId === 'alpha')
    await page.goto('/#/thread/alpha')
    const trigger = page.getByRole('button', { name: 'Conversation actions', exact: true })
    if (count > 1) await trigger.evaluate(node => { Object.assign(node.style, { position: 'fixed', right: '8px', bottom: '8px', zIndex: '1000' }) })
    await trigger.click()
    const menu = page.locator('#thread-menu')
    await menu.getByRole('menuitem', { name: 'Related threads', exact: true }).click()
    const related = menu.getByRole('menu', { name: 'Related threads', exact: true })
    await expect(related.getByRole('status')).toHaveText('Loading related threads…')
    const parent = related.getByRole('menuitem', { name: 'Back to parent', exact: true })
    const bounds = (await parent.boundingBox())!
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    await page.mouse.down()
    release()
    await expect(related.locator('a[href="#/thread/known-child"]')).toBeVisible()
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    await page.mouse.up()
    await expect(page).toHaveURL(/#\/thread\/beta$/)
    if (width < 768) await expect(page.locator('.layout')).toHaveAttribute('data-sidebar', 'closed')
  })

  for (const recovery of ['menu', 'properties']) test(`reports immediate sidebar action failures with ${recovery} retry while preserving a New thread draft at ${width}px`, { tag: ['@threads', '@composer', '@protocol', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    const fixture = await installFixture(page, '**/codex/ws', false, true, true)
    fixture.useNativeSidebar()
    fixture.deferDiscovery('thread/readState/update')
    await page.goto('/#/new')
    const layout = page.locator('.layout')
    if (width < 768 && await layout.getAttribute('data-sidebar') === 'open') {
      await page.getByRole('button', { name: 'Close threads', exact: true }).click()
    }
    const draft = page.getByRole('textbox', { name: 'Message', exact: true })
    await draft.fill('Keep the new conversation draft')
    if (width < 768) await page.getByRole('button', { name: 'Threads', exact: true }).click()
    await page.locator('[data-action-thread=alpha]').click()
    await page.locator('#thread-menu').getByRole('menuitem', { name: 'Mark as read', exact: true }).click()
    const mutations = () => fixture.frames.filter(frame => frame.method === 'thread/readState/update')
    await expect.poll(() => mutations().length).toBe(1)
    fixture.failDeferredDiscovery('thread/readState/update')
    const alert = page.locator(width < 768 ? '#list-error' : '#error')
    await expect(alert).toBeVisible()
    await expect(alert).toContainText('Mark as read for Alpha')
    await expect(alert).toContainText('Could not confirm the thread change.')
    await expect(draft).toHaveValue('Keep the new conversation draft')
    await expect(page).toHaveURL(/#\/new$/)
    expect(mutations().map(frame => frame.params?.threadId)).toEqual(['alpha'])
    expect(fixture.frames.filter(frame => frame.method === 'thread/resume')).toHaveLength(0)
    await page.locator('[data-action-thread=alpha]').click()
    if (recovery === 'properties') {
      await page.locator('#thread-menu').getByRole('menuitem', { name: 'Properties', exact: true }).click()
      await page.locator('#thread-actions-dialog').getByRole('button', { name: 'Mark as read', exact: true }).click()
      await expect(page.locator('#thread-actions-dialog').getByRole('button', { name: 'Mark as unread', exact: true })).toBeVisible()
      await page.locator('#thread-actions-dialog').getByRole('button', { name: 'Close', exact: true }).click()
    } else await page.locator('#thread-menu').getByRole('menuitem', { name: 'Mark as read', exact: true }).click()
    await expect.poll(() => mutations().length).toBe(2)
    await expect(page.locator('[data-thread-id=alpha]').getByAltText('Unread', { exact: true })).toHaveCount(0)
    await expect(alert).toBeHidden()
    await expect(draft).toHaveValue('Keep the new conversation draft')
    await expect(page).toHaveURL(/#\/new$/)
  })
}

for (const width of [1280, 390]) {
  test(`keeps an unaffected Properties button clickable across read-state updates at ${width}px`, { tag: ['@threads', '@protocol', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    const fixture = await installFixture(page, '**/codex/ws', false, true)
    fixture.useNativeSidebar()
    await page.goto('/#/thread/alpha')
    if (width < 768) await page.getByRole('button', { name: 'Threads', exact: true }).click()
    await page.getByRole('button', { name: 'More threads', exact: true }).click()
    await page.locator('[data-action-thread=beta]').click()
    const menu = page.locator('#thread-menu')
    const properties = menu.getByRole('menuitem', { name: 'Properties', exact: true })
    const bounds = (await properties.boundingBox())!
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    await page.mouse.down()
    fixture.notify('thread/readState/changed', { threadId: 'beta', readState: {
      firstUnread: { type: 'threadStart' }, revision: 'beta-external',
    } })
    await expect(menu.getByRole('menuitem', { name: 'Mark as read', exact: true })).toBeVisible()
    await page.mouse.up()
    await expect(page.locator('#thread-actions-dialog').getByRole('heading', { name: 'Beta', exact: true })).toBeVisible()
    await expect(page).toHaveURL(/#\/thread\/alpha$/)
  })

  for (const betaOutcome of ['success', 'failure']) test(`retains concurrent sidebar outcomes after Beta ${betaOutcome} on New thread at ${width}px`, { tag: ['@threads', '@composer', '@protocol', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 })
    const fixture = await installFixture(page, '**/codex/ws', false, true, true)
    fixture.useNativeSidebar()
    fixture.deferDiscovery('thread/readState/update')
    await page.goto('/#/new')
    const layout = page.locator('.layout')
    if (width < 768 && await layout.getAttribute('data-sidebar') === 'open') {
      await page.getByRole('button', { name: 'Close threads', exact: true }).click()
    }
    const draft = page.getByRole('textbox', { name: 'Message', exact: true })
    await draft.fill('Preserve the concurrent action draft')
    if (width < 768) await page.getByRole('button', { name: 'Threads', exact: true }).click()
    await page.getByRole('button', { name: 'More threads', exact: true }).click()
    const menu = page.locator('#thread-menu')
    await page.locator('[data-action-thread=alpha]').click()
    await menu.getByRole('menuitem', { name: 'Mark as read', exact: true }).click()
    const updates = () => fixture.frames.filter(frame => frame.method === 'thread/readState/update')
    await expect.poll(() => updates().length).toBe(1)
    const alphaRequest = updates()[0]
    if (betaOutcome === 'failure') fixture.deferDiscovery('thread/readState/update')
    await page.locator('[data-action-thread=beta]').click()
    await menu.getByRole('menuitem', { name: 'Mark as unread', exact: true }).click()
    await expect.poll(() => updates().length).toBe(2)
    const reject = (frame: Frame) => fixture.sockets.at(-1)!.send(JSON.stringify({ id: frame.id,
      error: { code: -32603, message: 'Concurrent fixture rejection' } }))
    const alert = page.locator(width < 768 ? '#list-error' : '#error')
    if (betaOutcome === 'failure') {
      reject(updates()[1])
      await expect(alert).toContainText('Mark as unread for Beta')
    } else await expect(page.locator('[data-thread-id=beta]').getByAltText('Unread', { exact: true })).toHaveCount(1)
    reject(alphaRequest)
    await expect(alert).toBeVisible()
    await expect(alert).toContainText('Mark as read for Alpha')
    if (betaOutcome === 'failure') await expect(alert).toContainText('Mark as unread for Beta')
    await expect(draft).toHaveValue('Preserve the concurrent action draft')
    await expect(page).toHaveURL(/#\/new$/)
    expect(updates().map(frame => frame.params?.threadId)).toEqual(['alpha', 'beta'])
    expect(fixture.frames.filter(frame => frame.method === 'thread/resume')).toHaveLength(0)
    if (betaOutcome === 'failure') {
      await page.locator('[data-action-thread=alpha]').click()
      await menu.getByRole('menuitem', { name: 'Properties', exact: true }).click()
      const dialog = page.locator('#thread-actions-dialog')
      await dialog.getByRole('button', { name: 'Mark as read', exact: true }).click()
      await expect(dialog.getByRole('button', { name: 'Mark as unread', exact: true })).toBeVisible()
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(alert).not.toContainText('Mark as read for Alpha')
      await expect(alert).toContainText('Mark as unread for Beta')
      await page.locator('[data-action-thread=beta]').click()
      await menu.getByRole('menuitem', { name: 'Mark as unread', exact: true }).click()
      await expect(page.locator('[data-thread-id=beta]').getByAltText('Unread', { exact: true })).toHaveCount(1)
      await expect(alert).toBeHidden()
      expect(updates().map(frame => frame.params?.threadId)).toEqual(['alpha', 'beta', 'alpha', 'beta'])
      await expect(draft).toHaveValue('Preserve the concurrent action draft')
    }
  })
}

test('answer file notation resolves repository lines and saves deliverables on demand', {
  tag: ['@markdown', '@workspace', '@history'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  fixture.commands.repositoryRoots.set('/workspace/alpha', '/workspace')
  fixture.commands.contents.set('/workspace/src/main_%[1].py', Buffer.from('one\ntwo\nthree\nfour\n'))
  fixture.commands.contents.set('/elsewhere/report_%[final].pdf', Buffer.from('%PDF fixture\0'))
  const marker = 'filepath="example.txt" purpose="source"'
  fixture.setRecentItems([
    { id: 'literal', type: 'userMessage', content: [{ type: 'text', text: marker }] },
    agent([marker, '〖F:src/main_%[1].py†L2-L3〗', '〖F:src/main_%[1].py†L9〗',
      'filepath="/elsewhere/report_%[final].pdf" purpose="output"'].join('\n\n')),
  ])
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  const reply = page.locator('[data-type=agentMessage]')
  await expect(page.locator('[data-type=userMessage] .markdown')).toHaveText(marker)
  await expect(reply.getByRole('button', { name: 'example.txt' })).toBeVisible()
  expect(fixture.frames.filter(frame => frame.method === 'command/exec'
    && (frame.params?.command as string[] | undefined)?.[3]?.includes('def repository_root'))).toHaveLength(0)
  await reply.getByRole('button', { name: 'src/main_%[1].py L2–L3' }).click()
  await expect(reply.locator('mark')).toHaveText('two\nthree')
  await expect(reply.getByText('/workspace/src/main_%[1].py', { exact: true })).toBeVisible()
  await reply.getByRole('button', { name: 'src/main_%[1].py L9' }).click()
  await expect(reply.getByText('Some or all requested lines are outside this file.')).toBeVisible()
  const card = reply.locator('.answer-file-card')
  await expect(card.getByText('PDF file')).toBeVisible()
  const download = page.waitForEvent('download')
  await card.getByRole('button', { name: 'Save', exact: true }).click()
  const saved = await download
  expect(saved.suggestedFilename()).toBe('report_%[final].pdf')
  expect(await readFile(await saved.path())).toEqual(Buffer.from('%PDF fixture\0'))
})

test('answer citations update in place from explicit turn results and saved history', {
  tag: ['@markdown', '@history', '@workspace'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  fixture.commands.contents.set('source.md', Buffer.from('# Citation material'))
  const text = '[Stable preview](example.txt:2) citeturn0search0turn0search1 and citeturn0search0.'
    + '\n\nfilecitefile-1file-2file-3'
  const result = { type: 'text_result', ref_id: 'turn0search0', title: 'Supported result', url: 'https://example.org/reference' }
  const query = { id: 'search', type: 'webSearch', query: 'reference', action: null, results: [
    result, { ...result }, { ref_id: 'turn0search1', title: 'Wrong scheme', url: 'javascript:alert(1)' },
  ] }
  const tool = { id: 'materials', type: 'mcpToolCall', server: 'sources', tool: 'find', arguments: {}, status: 'completed',
    result: { content: [{ type: 'text', text: '{"ref_id":"file-3","path":"unconfirmed.md"}' }],
      structuredContent: { citations: [
        { ref_id: 'file-1', path: 'source.md' }, { ref_id: 'file-2', name: 'Named material' },
      ] } },
  }
  fixture.setRecentItems([agent(text), query, tool])
  await page.goto('/')
  await page.getByRole('link', { name: /Alpha/ }).click()
  const saved = page.locator('[data-turn-id=recent] [data-type=agentMessage]')
  await expect(saved.getByRole('link', { name: '1 · example.org' })).toHaveCount(2)
  await expect(saved.getByRole('link', { name: '1 · example.org' }).first()).toHaveAttribute('href', result.url)
  await saved.getByRole('button', { name: '2 · Web' }).click()
  await expect(saved.getByText('The matching web result has no valid HTTP(S) URL and title.')).toBeVisible()
  await saved.getByRole('button', { name: '4 · Named material' }).click()
  await expect(saved.getByText('file-2', { exact: true })).toBeVisible()
  await saved.getByRole('button', { name: '5 · File' }).click()
  await expect(saved.getByText('No explicit file or material mapping is available in this turn.')).toBeVisible()
  await saved.getByRole('button', { name: '3 · source.md' }).click()
  await expect(saved.getByRole('heading', { name: 'Citation material' })).toBeVisible()

  const identity = { threadId: 'alpha', turnId: 'citation-live' }
  fixture.notify('turn/started', { threadId: 'alpha', turn: turn(identity.turnId, 'inProgress', [agent('')]) })
  const live = page.locator('[data-turn-id=citation-live] [data-type=agentMessage]')
  const delta = (value: string) => fixture.notify('item/agentMessage/delta', { ...identity, itemId: 'response', delta: value })
  delta(text.replace('', ''))
  await expect(live.getByRole('button', { name: '1 · Web' })).toBeVisible()
  await expect(live.getByRole('link', { name: /example.org/ })).toHaveCount(0)
  fixture.notify('item/completed', { ...identity, item: agent(text) })
  await expect(live.getByRole('button', { name: '1 · Web' })).toHaveCount(2)
  await live.getByRole('button', { name: 'Stable preview' }).click()
  await expect(live.locator('mark')).toBeVisible()
  const mark = await live.locator('mark').elementHandle()
  fixture.notify('item/completed', { ...identity, item: query })
  await expect(live.getByRole('link', { name: '1 · example.org' })).toHaveCount(2)
  expect(await mark!.evaluate(node => node.isConnected)).toBe(true)
  fixture.notify('item/completed', { ...identity, item: {
    ...query, id: 'conflict', results: [{ ...result, url: 'https://example.net/different' }],
  } })
  await live.getByRole('button', { name: '1 · Web' }).first().click()
  await expect(live.locator('.citation-details:visible').getByText('The turn contains conflicting records for this citation ID.')).toBeVisible()
  await expect(saved.getByRole('link', { name: '1 · example.org' })).toHaveCount(2)

  await page.reload()
  await expect(saved.getByRole('link', { name: '1 · example.org' })).toHaveCount(2)
})

for (const [width, colorScheme] of [[320, 'dark'], [390, 'light'], [1500, 'light']] as const) {
  test(`answer visualization source fits and supports file operations at ${width}px`, {
    tag: ['@markdown', '@history', '@workspace', ...(width < 768 ? ['@mobile'] : [])],
  }, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 760 })
    await page.emulateMedia({ colorScheme })
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const fixture = await installFixture(page)
    fixture.enableWorkspaceCommands()
    const source = '<p>Source as text</p>\n<script>document.body.dataset.ran = "yes"</script>\n'
    fixture.commands.contents.set('/output/chart.html', Buffer.from(source))
    fixture.commands.contents.set('big.html', Buffer.alloc(10 * 1024 * 1024 + 1))
    fixture.setRecentItems([agent([
      'visualize{"path":"/output/chart.html","title":"Chart","mode":"wide"}',
      'visualize{"path":"missing.html"}',
      'visualize{"path":"big.html"}',
    ].join('\n'))])
    await page.goto('/#/thread/alpha')
    const card = page.locator('.answer-visualization').filter({ has: page.getByRole('heading', { name: 'Chart' }) })
    await expect(card.getByText('/output/chart.html · Outside the working directory')).toBeVisible()
    await expect(page.getByText('/workspace/alpha/missing.html', { exact: true })).toBeVisible()
    expect(fileReadCommands(fixture)).toEqual([])
    const button = card.getByRole('button', { name: 'Source', exact: true })
    await button.focus()
    await page.keyboard.press('Enter')
    const html = card.getByLabel('HTML source')
    await expect(html).toBeVisible()
    expect(await html.textContent()).toBe(source)
    await expect(card.locator('iframe, script')).toHaveCount(0)
    await card.getByRole('button', { name: 'Copy', exact: true }).click()
    await expect(card.getByRole('status')).toHaveText('Copied')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(source)
    const download = page.waitForEvent('download')
    await card.getByRole('button', { name: 'Save', exact: true }).click()
    const saved = await download
    expect(saved.suggestedFilename()).toBe('chart.html')
    expect(await readFile(await saved.path(), 'utf8')).toBe(source)
    expect(fileReadCommands(fixture).map(({ args }) => args.slice(0, 2))).toEqual([['/output/chart.html', 'complete']])
    const dimensions = await card.evaluate(node => {
      const card = node.getBoundingClientRect()
      const scroll = node.closest('#scroll')!.getBoundingClientRect()
      return { width: card.width, left: card.left - scroll.left, right: scroll.right - card.right }
    })
    expect(dimensions.left).toBeGreaterThanOrEqual(0)
    expect(dimensions.right).toBeGreaterThanOrEqual(0)
    if (width === 1500) expect(dimensions.width).toBe(1024)
    for (const [name, error] of [['missing.html', 'The file is missing.'], ['big.html', 'The file exceeds the size limit for this operation.']]) {
      const failed = page.locator('.answer-visualization').filter({ has: page.getByRole('heading', { name, exact: true }) })
      await failed.getByRole('button', { name: 'Source', exact: true }).click()
      await expect(failed.getByRole('status')).toHaveText(error)
    }
  })
}

test('answer visualization runs confirmed HTML in one isolated frame with loopback network access', {
  tag: ['@markdown', '@workspace', '@history', '@approvals-subagents'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  const network = await visualizationNetwork(png)
  try {
    const markup = '<!doctype html><html lang="en"><head><title>Local fixture</title>'
      + `<link rel="stylesheet" href="${network.http}/theme.css"></head><body>`
      + '<label>Selection <input></label><button id="increment">Increment</button><output id="count">0</output>'
      + '<p id="library"></p><p id="http"></p><p id="ws"></p><p id="access"></p>'
      + `<img src="${network.http}/pixel.png" alt="Fixture pixel"><script src="${network.http}/library.js"></script>`
      + `<script>
        const read = getter => { try { getter(); return 'allowed' } catch (error) { return error.name } };
        access.textContent = [read(() => parent.document.body), read(() => localStorage.length),
          read(() => parent.localStorage.length), self.origin].join(' ');
        increment.onclick = () => { count.value = Number(count.value) + 1 };
        fetch('${network.http}/api').then(value => value.json()).then(data => document.querySelector('#http').textContent = data.value);
        new WebSocket('${network.ws}').onmessage = event => { document.querySelector('#ws').textContent = event.data };
      </script></body></html>`
    const notation = 'visualize{"path":"/output/network.html","title":"Local fixture","mode":"wide"}'
    fixture.commands.contents.set('/output/network.html', Buffer.from(markup))
    fixture.setRecentItems([agent(notation + '\n\ncitelateWeb')])
    await page.goto('/#/thread/alpha')
    const card = page.locator('.answer-visualization')
    await expect(card.getByText('Run only trusted HTML.', { exact: false })).toBeVisible()
    await expect(card.locator('iframe')).toHaveCount(0)
    expect(network.requests).toEqual([])
    await card.getByRole('button', { name: 'Source', exact: true }).click()
    await expect(card.getByLabel('HTML source')).toBeVisible()
    expect(network.requests).toEqual([])
    fixture.commands.contents.set('/output/network.html', Buffer.from('<p>Replacement on disk</p>'))
    await card.getByRole('button', { name: 'Run', exact: true }).click()
    const frame = card.frameLocator('iframe')
    const iframe = await card.locator('iframe').elementHandle()
    await expect(card.locator('iframe')).toHaveAttribute('sandbox', 'allow-scripts')
    await expect(frame.locator('#access')).toHaveText('SecurityError SecurityError SecurityError null')
    await expect(frame.locator('#library')).toHaveText('Library loaded')
    await expect(frame.locator('#library')).toHaveCSS('color', 'rgb(0, 80, 120)')
    await expect(frame.getByRole('img')).toHaveJSProperty('naturalWidth', 1)
    await expect(frame.locator('#http')).toHaveText('HTTP worked')
    await expect(frame.locator('#ws')).toHaveText('WebSocket worked')
    expect(network.requests.find(request => request.path === '/api')?.origin).toBe('null')
    expect(network.requests.find(request => request.path === '/fixture')?.origin).toBe('null')
    expect(fileReadCommands(fixture).map(({ args }) => args.slice(0, 2))).toEqual([['/output/network.html', 'complete']])
    const input = frame.getByRole('textbox', { name: 'Selection' })
    await input.fill('Keep this value')
    await frame.getByRole('button', { name: 'Increment' }).click()

    await card.getByRole('button', { name: 'Expand', exact: true }).click()
    await expect(card.locator('dialog:modal')).toBeVisible()
    await expect(input).toHaveValue('Keep this value')
    await expect(frame.locator('#count')).toHaveText('1')
    fixture.request('viz-question', 'item/tool/requestUserInput', {
      threadId: 'alpha', turnId: 'recent', itemId: 'question', isBlocking: true,
      questions: [{ id: 'q', header: 'Chart question', question: 'Continue?', options: null, isOther: false, isSecret: false }],
    })
    await expect(page.locator('#user-input-dialog')).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(card.locator('dialog:modal')).toHaveCount(0)
    const question = page.getByRole('dialog', { name: 'Pending questions' })
    await expect(question).toBeVisible()
    await question.getByRole('button', { name: 'Close', exact: true }).click()
    fixture.request('viz-approval', 'item/commandExecution/requestApproval', {
      threadId: 'alpha', turnId: 'recent', itemId: 'approval', command: 'echo fixture',
    })
    const approval = page.locator('#approval-dialog')
    await expect(approval).toBeVisible()
    await approval.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(input).toHaveValue('Keep this value')

    fixture.notify('item/completed', { threadId: 'alpha', turnId: 'recent', item: {
      type: 'webSearch', id: 'late-viz-search', query: 'Local fixture', action: null,
      results: [{ ref_id: 'lateWeb', title: 'Local reference', url: network.http + '/api' }],
    } })
    await expect(page.locator('.citation-badge', { hasText: '127.0.0.1' })).toBeVisible()
    expect(await iframe!.evaluate(node => node.isConnected)).toBe(true)
    await expect(frame.locator('#count')).toHaveText('1')
    expect(network.requests.filter(request => request.path === '/library.js')).toHaveLength(1)
    await card.getByRole('button', { name: 'Source', exact: true }).click()
    await expect(card.locator('iframe')).toHaveCount(0)
    expect(await card.getByLabel('HTML source').textContent()).toBe(markup)
    await expect(card.getByRole('button', { name: 'Run', exact: true })).toBeVisible()
  } finally {
    await network.close()
  }
})

test('answer visualization cancels execution and retrieval at conversation boundaries', {
  tag: ['@markdown', '@connection', '@threads', '@history'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  const notation = 'visualize{"path":"interactive.html","title":"Lifecycle"}'
  fixture.commands.contents.set('interactive.html', Buffer.from('<p id="ready">Waiting</p><script>ready.textContent = "Running"</script>'))
  fixture.setRecentItems([agent(notation)])
  await page.goto('/#/thread/alpha')
  const card = page.locator('.answer-visualization')
  const frame = card.frameLocator('iframe')
  const run = card.getByRole('button', { name: 'Run', exact: true })
  const stop = card.getByRole('button', { name: 'Stop', exact: true })
  await expect(run).toBeVisible()
  await expect(card.locator('iframe')).toHaveCount(0)

  fixture.commands.holdDownload('interactive.html')
  await run.click()
  await expect.poll(() => fileReadCommands(fixture).filter(({ args }) => args[0].endsWith('interactive.html'))).toHaveLength(1)
  await stop.click()
  await expect.poll(() => fixture.frames.some(frame => frame.method === 'command/exec/terminate'
    && frame.params?.processId === fileReadCommands(fixture).find(({ args }) => args[0].endsWith('interactive.html'))?.id)).toBe(true)
  fixture.commands.release()
  await expect(card.locator('iframe')).toHaveCount(0)

  await run.click()
  await expect(frame.locator('#ready')).toHaveText('Running')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(frame.locator('html')).toHaveCSS('background-color', 'rgb(22, 22, 22)')
  await enterStandbyFromSidebar(page)
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible()
  await expect(card.locator('iframe')).toHaveCount(0)
  await page.getByRole('button', { name: 'Resume', exact: true }).click()
  await expect(run).toBeVisible()
  await expect(card.locator('iframe')).toHaveCount(0)

  await run.click()
  await expect(frame.locator('#ready')).toHaveText('Running')
  fixture.notify('item/completed', { threadId: 'alpha', turnId: 'recent', item: agent('Revised answer\n\n' + notation) })
  await expect(page.getByText('Revised answer', { exact: true })).toBeVisible()
  await expect(card.locator('iframe')).toHaveCount(0)
  await run.click()
  await expect(frame.locator('#ready')).toHaveText('Running')
  await page.getByRole('link', { name: /Beta/ }).click()
  await expect(page.locator('.visualization-display iframe')).toHaveCount(0)
  await page.getByRole('link', { name: /Alpha/ }).click()
  await expect(run).toBeVisible()
  await expect(card.locator('iframe')).toHaveCount(0)

  await run.click()
  await expect(frame.locator('#ready')).toHaveText('Running')
  await fixture.sockets.at(-1)!.close({ code: 1011 })
  await expect(page.locator('.visualization-display iframe')).toHaveCount(0)
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled()
  await expect(run).toBeVisible()
  await expect(card.locator('iframe')).toHaveCount(0)
})

test('answer visualization inherits the web delivery content security policy', {
  tag: ['@markdown', '@workspace'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  fixture.commands.contents.set('restricted.html',
    Buffer.from('<!doctype html><p id="readable">Script blocked</p><script>readable.textContent = "Script ran"</script>'))
  fixture.setRecentItems([agent('visualize{"path":"restricted.html"}')])
  await page.route('http://127.0.0.1:4173/', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: {
      ...response.headers(),
      'Content-Security-Policy': "script-src 'self' 'sha384-hH4NOxDIQY57RnVrD2fqqLH/RL4DK2iPPnw/nHh2KuepyxA6z62hUUPNnuXf6AMX'",
    } })
  })
  await page.goto('/#/thread/alpha')
  const card = page.locator('.answer-visualization')
  await card.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(card.frameLocator('iframe').locator('#readable')).toHaveText('Script blocked')
})

test('answer visualization preserves a reader’s position when a card above grows or stops', {
  tag: ['@markdown', '@history'],
}, async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.enableWorkspaceCommands()
  fixture.commands.contents.set('anchor.html', Buffer.from('<p>Inline preview</p>'))
  fixture.setRecentItems([agent(['visualize{"path":"anchor.html"}',
    ...Array.from({ length: 70 }, (_, index) => 'Reading paragraph ' + index),
  ].join('\n\n'))])
  await page.goto('/#/thread/alpha')
  const anchor = page.getByText('Reading paragraph 30', { exact: true })
  await anchor.evaluate(node => {
    const area = node.closest('#scroll')!
    area.scrollTop += node.getBoundingClientRect().top - area.getBoundingClientRect().top - 8
  })
  const offset = () => anchor.evaluate(node => node.getBoundingClientRect().top - node.closest('#scroll')!.getBoundingClientRect().top)
  const before = await offset()
  const card = page.locator('.answer-visualization')
  await card.getByRole('button', { name: 'Run', exact: true }).evaluate(button => (button as HTMLButtonElement).click())
  await expect(card.frameLocator('iframe').getByText('Inline preview')).toBeVisible()
  expect(Math.abs(await offset() - before)).toBeLessThanOrEqual(1)
  await card.getByRole('button', { name: 'Stop', exact: true }).evaluate(button => (button as HTMLButtonElement).click())
  await expect(card.locator('iframe')).toHaveCount(0)
  expect(Math.abs(await offset() - before)).toBeLessThanOrEqual(1)
})
