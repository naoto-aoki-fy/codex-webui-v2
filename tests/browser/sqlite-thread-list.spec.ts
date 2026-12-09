import { iconPath, openSidebarOptions, openListOptions, expect, test, type Locator, type Page, type WebSocketRoute } from '../fixtures/browser.ts'
import { replySqlite, replyToThreadCandidates, type CandidateRequest, type CandidateRow } from '../fixtures/thread-candidates.ts'

const pin = { id: '01984de2-8f74-7c91-a3b2-5c5e937cf318', name: 'Pinned', appearance: null }
const project = { id: 'workspace', name: 'Workspace', roots: [{ path: '/sqlite/main' }],
  metadata: {}, createdAt: 1, updatedAt: 1, recencyAt: 2 }
const empty = { ...project, id: 'empty', name: 'Empty', roots: [], recencyAt: null }
const rows = Array.from({ length: 45 }, (_, index) => ({
  id: 'row-' + String(index).padStart(2, '0'), name: 'Same title', cwd: '/sqlite/main',
  createdAt: 1, updatedAt: 2, projectId: project.id,
  threadSource: index === 44 || index === 41 ? 'user' as const
    : index === 42 || index === 38 ? 'automation' as const : null,
}))
const pinned = { ...rows[0], id: 'pin', name: 'Pinned fixture', section: pin }
const archived = { ...rows[0], id: 'archived', name: 'Archived fixture' }
const readStates = { 'row-44': { firstUnread: { type: 'threadStart' as const }, revision: 'receipt' } }
const sqliteReadStates = { ...readStates, 'row-42': readStates['row-44'],
  'row-39': { firstUnread: { type: 'turn' as const, turnId: 'stored-turn' }, revision: 'legacy-receipt' } }
const listApis = ['thread/list', 'project/list', 'threadSection/list']

async function installFixture(page: Page, initialMissing: string[] = [], directoryRows: (CandidateRow & { archived?: boolean })[] = [...rows]) {
  const requests: (CandidateRequest & { projectId?: string; sqliteHome: string })[] = []
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const sockets: WebSocketRoute[] = []
  const resumed: string[] = []
  const nativeMetadata = new Map<string, object>()
  let missing = new Set(initialMissing)
  let failure = false
  let directoryPathFailure = false
  const directoryFailures = new Set<string>()
  let delayedFeature: string | undefined
  let release: (() => void) | undefined

  await page.routeWebSocket('**/codex/ws', socket => {
    sockets.push(socket)
    socket.onMessage(raw => {
      const { id, method, params } = JSON.parse(String(raw))
      if (id === undefined) return
      calls.push({ method, params })
      const reply = (result: unknown) => socket.send(JSON.stringify({ id, result }))
      const native = (threadId: string, active = false) => ({
        id: threadId, name: 'Native ' + threadId, cwd: '/native', projectId: project.id,
        section: threadId === pinned.id ? pin : null,
        status: active ? { type: 'active', activeFlags: [] } : { type: 'idle' },
        ...nativeMetadata.get(threadId),
      })
      switch (method) {
        case 'initialize': return reply({ userAgent: 'fixture', platformOs: 'linux', codexHome: '/codex-home' })
        case 'command/exec': {
          const frame = { id, processId: params.processId }
          expect(params.command.slice(0, 3)).toEqual(['python3', '-I', '-c'])
          expect(params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
          expect(params.disableTimeout).toBe(true)
          expect(params).not.toHaveProperty('timeoutMs')
          const request = JSON.parse(params.command[4])
          expect(request.codexHome).toBe('/codex-home')
          requests.push(request)
          const { feature } = request
          if (missing.has(feature)) {
            return replySqlite(socket, frame, { status: 'unsupported' })
          }
          if (feature === 'projects') {
            return replySqlite(socket, frame, { rows: [project, empty], cursor: null })
          }
          if (feature === 'pinned') return replySqlite(socket, frame, { available: true })
          if (feature === 'directoryPaths') {
            if (directoryPathFailure) return replySqlite(socket, frame, { status: 'unavailable' })
            const paths = [...new Set([...directoryRows, archived].map(row => row.cwd))].sort()
            const start = request.cursor === null ? 0 : paths.indexOf(request.cursor) + 1
            const cwds = paths.slice(start, start + 40)
            const summaries = cwds.map(cwd => {
              const updates = directoryRows.filter(row => row.cwd === cwd && !row.archived && row.section?.id !== pin.id
                && (!request.modelProviders?.length || request.modelProviders.includes(row.modelProvider ?? '')))
                .map(row => (row.updatedAt ?? row.createdAt) * 1000)
              return [cwd, updates.length ? Math.max(...updates) : null]
            })
            const send = () => replySqlite(socket, frame,
              { rows: summaries, cursor: paths.length > start + 40 ? cwds.at(-1) : null })
            if (delayedFeature === feature) {
              delayedFeature = undefined
              release = send
            } else send()
            return
          }
          if (feature === 'directoryThreads' && directoryFailures.delete(request.cwd)) {
            return replySqlite(socket, frame, { status: 'unavailable' })
          }
          if (feature === 'ordinary' && failure) return replySqlite(socket, frame, { status: 'unavailable' })
          const selected = feature === 'pinnedMembers' ? [pinned]
            : request.archived ? [archived] : request.searchTerm ? [rows[44]]
            : feature === 'directoryThreads' ? [...directoryRows.filter(row => !row.archived), pinned]
            : feature === 'projectMembers' ? rows : [...rows, pinned]
          const oldSchema = feature === 'ordinary' && missing.has('membership')
          const unknownReceipts = feature === 'ordinary'
            && (oldSchema || missing.has('receipts') || missing.has('thread_source'))
          const send = () => replyToThreadCandidates(socket, frame, request, selected,
            unknownReceipts ? null : sqliteReadStates,
            oldSchema ? { projects: false, sections: false } : undefined)
          if (feature === delayedFeature) {
            delayedFeature = undefined
            release = feature === 'ordinary'
              ? () => replyToThreadCandidates(socket, frame, request, [
                { ...rows[0], id: 'stale-list-row', name: 'Old connection row' },
              ])
              : send
          } else send()
          return
        }
        case 'thread/loaded/list': return reply({ data: ['row-43'], nextCursor: null })
        case 'thread/read': return reply({ thread: native(params.threadId, true) })
        case 'thread/readState/update': return reply({ readState: {
          firstUnread: params.operation.type === 'read' ? null : { type: 'threadStart' }, revision: 'updated',
        } })
        case 'thread/resume':
          resumed.push(params.threadId)
          return reply({ thread: native(params.threadId), initialTurnsPage: {
            data: params.threadId === 'selected-thread' ? [{ id: 'restored-turn', status: 'completed', error: null, items: [
              { id: 'restored-message', type: 'agentMessage', text: 'Restored conversation' },
            ] }] : [],
            nextCursor: null,
          } })
        case 'thread/list':
          if (params.ancestorThreadId) return reply({ data: [], nextCursor: null })
          if (params.includedThreadIds) {
            if (missing.has('membership') && params.cursor === null) {
              return reply({ data: [native('outside-candidate')], nextCursor: 'candidate-page',
                readStates: { 'row-42': readStates['row-44'] } })
            }
            const data = (params.includedThreadIds as string[]).toReversed().map(threadId =>
              missing.has('receipts') && threadId === 'row-44'
                ? { ...native(threadId), section: pin, projectId: empty.id }
                : native(threadId))
            return reply({ data, nextCursor: missing.has('membership') ? 'unused-page' : null, readStates })
          }
          return reply({ data: [native('legacy-member')], nextCursor: null })
        case 'project/list': return reply({ data: [project, empty], nextCursor: null })
        case 'threadSection/list': return reply({ data: [pin], nextCursor: null })
        default: return reply({ data: [], nextCursor: null })
      }
    })
  })
  return { requests, calls, sockets, resumed, metadata: (id: string, extras: object) => nativeMetadata.set(id, extras), fallback: () => calls.filter(call => listApis.includes(call.method)),
    fail: (value: boolean) => { failure = value },
    failDirectoryPaths: (value: boolean) => { directoryPathFailure = value },
    failDirectory: (cwd: string) => { directoryFailures.add(cwd) },
    upgrade: () => { missing = new Set() },
    delay: (feature = 'projectMembers') => { delayedFeature = feature },
    hasDelayed: () => !!release, release: () => {
      const respond = release!
      release = undefined
      respond()
    } }
}

async function startInProjectsView(page: Page) {
  await page.addInitScript(() => localStorage.setItem('codex-webui.v2.sidebarView', 'projects'))
}

const workspace = (page: Page) => page.getByRole('region', { name: 'Workspace', exact: true })
const members = (page: Page) => workspace(page).locator('[data-thread-id]')
async function expand(page: Page) {
  const toggle = workspace(page).getByRole('button', { name: 'Toggle Workspace', exact: true })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
}

test.describe('', { tag: ['@threads', '@protocol'] }, () => {
  test('loads related ancestry for an indexed row without opening or acknowledging it', { tag: '@approvals-subagents' }, async ({ page }) => {
    const fixture = await installFixture(page)
    fixture.metadata('row-44', { parentThreadId: 'native-parent', forkedFromId: 'selected-thread' })
    await startInProjectsView(page)
    await page.goto('/#/thread/selected-thread')
    await expect(members(page).first()).toHaveAttribute('data-thread-id', 'row-44')
    await workspace(page).locator('[data-action-thread=row-44]').click()
    const menu = page.locator('#thread-menu')
    await menu.getByRole('menuitem', { name: 'Related threads', exact: true }).click()
    const related = menu.getByRole('menu', { name: 'Related threads', exact: true })
    await expect(related.locator('a > span')).toHaveText(['Back to parent', 'Source conversation'])
    await expect(related.locator('a').first()).toHaveAttribute('href', '#/thread/native-parent')
    await expect(related.locator('a').last()).toHaveAttribute('href', '#/thread/selected-thread')
    await expect(related.getByRole('status')).toHaveCount(0)
    expect(fixture.calls.filter(call => call.method === 'thread/list' && call.params.ancestorThreadId)
      .map(call => call.params.ancestorThreadId)).toEqual(['row-44'])
    expect(fixture.calls.filter(call => call.method === 'thread/readState/update' && call.params.threadId === 'row-44')).toEqual([])
    expect(fixture.resumed).toEqual(['selected-thread'])
    await expect(page).toHaveURL(/#\/thread\/selected-thread$/)
    await page.keyboard.press('Escape')
    await expect(workspace(page).locator('[data-action-thread=row-44]')).toBeFocused()
  })

  test('keeps loaded SQLite pages on reconnect until a manual sidebar refresh', { tag: '@connection' }, async ({ page }) => {
    const fixture = await installFixture(page)
    await startInProjectsView(page)
    await page.goto('/')
    await expect(workspace(page)).toBeVisible()
    await expand(page)
    await expect(workspace(page).getByRole('button', { name: 'More project threads' })).toBeVisible()
    await page.getByRole('button', { name: 'More threads', exact: true }).click()
    await expect(page.locator('[data-thread-id=row-00]')).toBeVisible()
    const pinned = page.locator('[data-thread-id=pin]')
    await expect(pinned).toBeVisible()
    const original = await pinned.elementHandle()
    const before = fixture.requests.length
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await expect(page.locator('#thread-list-feedback')).toContainText('may have changed')
    expect(fixture.requests).toHaveLength(before)
    expect(fixture.fallback()).toEqual([])

    await (await openListOptions(page)).getByRole('button', { name: 'Refresh list', exact: true }).click()
    await expect(page.locator('#thread-list-feedback')).toBeHidden()
    const requests = fixture.requests.slice(before)
    expect(requests.filter(request => request.feature === 'ordinary').map(request => request.cursor))
      .toEqual([null, [2000, 'row-05']])
    expect(requests.filter(request => request.feature === 'projectMembers').map(request => request.projectId)).toEqual([project.id])
    expect(requests.filter(request => request.feature === 'pinnedMembers')).toHaveLength(1)
    expect(requests.filter(request => request.feature === 'projects')).toHaveLength(1)
    expect(fixture.fallback()).toEqual([])
    expect(await pinned.evaluate((node, saved) => node === saved, original)).toBe(true)
  })

  test('loads new sidebar pages when the SQLite history directory changes', { tag: ['@history', '@persistence'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    await page.goto('/')
    await expect(page.locator('[data-thread-id=row-44]')).toBeVisible()
    fixture.delay('directoryThreads')
    const before = fixture.requests.length
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    await page.getByLabel('SQLite history directory on App Server').fill('/alternate/history')
    await page.getByRole('button', { name: 'Save and Connect' }).click()
    await expect.poll(fixture.hasDelayed).toBe(true)
    expect(fixture.requests.slice(before).filter(request => request.feature.startsWith('directory'))
      .map(request => request.sqliteHome)).toEqual(['/alternate/history', '/alternate/history'])
    await expect(page.locator('[data-thread-id=row-44]')).toHaveCount(0)
    fixture.release()
    await expect(page.locator('[data-thread-id=row-44]')).toBeVisible()
  })

  test('restores the selected conversation while the initial list is pending and retires that list on reconnect', { tag: ['@connection', '@history', '@persistence'] }, async ({ page }) => {
    const fixture = await installFixture(page)
    fixture.delay('ordinary')
    await startInProjectsView(page)
    await page.goto('/#/thread/selected-thread')
    await expect.poll(fixture.hasDelayed).toBe(true)
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await expect(page.getByText('Restored conversation')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Loading threads…' })).toBeDisabled()

    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Save and Connect' }).click()
    await expect.poll(() => fixture.sockets.length).toBe(2)
    await expect(members(page).first()).toHaveAttribute('data-thread-id', 'row-44')
    await expect(page.getByText('Restored conversation')).toBeVisible()
    fixture.release()
    await expect(page.locator('#threads [data-thread-id=stale-list-row]')).toHaveCount(0)
    await expect(members(page).first()).toHaveAttribute('data-thread-id', 'row-44')
    expect(fixture.resumed).toEqual(['selected-thread', 'selected-thread'])
  })

  test('loads project groups, keyset pages, pins, directory groups and title search without list RPCs', async ({ page }) => {
    const fixture = await installFixture(page)
    await startInProjectsView(page)
    await page.goto('/')
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
    const listOptions = page.locator('#history-options summary')
    await listOptions.click()
    await expect(page.getByRole('radio', { name: 'Projects', exact: true })).toBeChecked()
    await expect(page.getByRole('region', { name: 'Empty' })).toBeVisible()
    const list = page.locator('#threads')
    await expect(list.locator('[data-thread-id=pin]')).toContainText('Pinned fixture')
    const first = members(page).first()
    await expect(first).toHaveAttribute('data-thread-id', 'row-44')
    await expect(first.getByAltText('Unread', { exact: true })).toBeVisible()
    await expect(members(page).nth(1).getByAltText('Running', { exact: true })).toBeVisible()
    const before = await first.textContent()
    await expand(page)
    await expect(members(page)).toHaveCount(40)
    await expect(first).toHaveText(before!)
    await workspace(page).getByRole('button', { name: 'More project threads' }).click()
    await expect(members(page)).toHaveCount(45)
    expect(fixture.requests.filter(request => request.feature === 'projectMembers')
      .map(request => request.cursor)).toEqual([null, [1000, 'row-05']])
    await first.click()
    await members(page).last().click()
    expect(fixture.resumed).toEqual(['row-44', 'row-00'])

    await listOptions.click()
    await page.getByRole('radio', { name: 'Directories' }).check()
    const directory = list.getByRole('region', { name: '/sqlite/main' })
    const directoryRows = directory.locator('[data-thread-id]')
    const moreThreads = page.getByRole('button', { name: 'More threads', exact: true })
    await expect(directoryRows).toHaveCount(5)
    await expect(moreThreads).toBeHidden()
    await directory.getByRole('button', { name: 'Show more threads', exact: true }).click()
    await expect(directoryRows).toHaveCount(10)
    expect(fixture.requests.filter(request => request.feature === 'ordinary')).toHaveLength(1)
    expect(fixture.requests.filter(request => request.feature === 'directoryThreads')
      .map(request => [request.cwd, request.cursor])).toEqual([
        ['/sqlite/main', null], ['/sqlite/main', [2000, 'row-40']],
      ])

    await page.getByRole('button', { name: 'Archived conversations' }).click()
    await expect(list.locator('[data-thread-id=archived]')).toContainText('Archived fixture')
    await page.getByRole('button', { name: 'Back to threads' }).click()
    await page.getByRole('searchbox', { name: 'Search threads' }).fill('Same')
    await expect(list.locator('[data-thread-id=row-44]')).toBeVisible()
    await expect.poll(() => fixture.requests.some(request => request.feature === 'search')).toBe(true)
    expect(fixture.fallback()).toEqual([])
    expect(fixture.calls.filter(call => call.method === 'thread/read').map(call => call.params.threadId)).toEqual(['row-43'])
  })

  test('matches wide single-line folder rows on mobile and preserves spacing across pages', { tag: '@mobile' }, async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 760 })
    await installFixture(page, [], rows.map(row => row.id === 'row-44' ? { ...row, projectId: null } : row))
    await page.goto('/')

    const threads = page.locator('#threads')
    const folder = threads.getByRole('region', { name: '/sqlite/main', exact: true })
    const folderRows = folder.locator('.thread-row')
    const singleLine = folderRows.filter({ has: page.locator('[data-thread-id="row-44"]') })
    const withDetails = folderRows.filter({ has: page.locator('[data-thread-id="row-43"]') })
    await expect(singleLine.locator('.thread-title')).toHaveText('Same title')
    await expect(singleLine.locator('.thread-time')).toBeVisible()
    await expect(singleLine.locator('.thread-details')).toHaveCount(0)
    const measureRow = () => singleLine.evaluate(row => {
      const { height, top } = row.getBoundingClientRect()
      return {
        height,
        titleOffset: row.querySelector('.thread-title')!.getBoundingClientRect().top - top,
        timeOffset: row.querySelector('.thread-time')!.getBoundingClientRect().top - top,
        linkHeight: row.querySelector('.thread')!.getBoundingClientRect().height,
        actionsHeight: row.querySelector('.thread-actions')!.getBoundingClientRect().height,
      }
    })
    const wide = await measureRow()
    expect(wide.height).toBeLessThan(44)

    for (const width of [767, 390]) {
      await page.setViewportSize({ width, height: 760 })
      await expect(singleLine).toBeVisible()
      const narrow = await measureRow()
      for (const field of ['height', 'titleOffset', 'timeOffset', 'linkHeight', 'actionsHeight'] as const) {
        expect(Math.abs(narrow[field] - wide[field]), `${field} at ${width}px (wide ${wide[field]}, narrow ${narrow[field]})`)
          .toBeLessThanOrEqual(1)
      }
      for (const control of [singleLine.getByRole('link'), singleLine.getByRole('button', { name: 'Thread actions' })]) {
        await expect(control).toHaveCSS('padding-block-start', '4px')
        await expect(control).toHaveCSS('padding-block-end', '4px')
      }

      await expect(withDetails.locator('.thread-details')).toHaveText('Workspace')
      for (const item of [withDetails, withDetails.getByRole('link'), withDetails.getByRole('button', { name: 'Thread actions' })]) {
        expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      }
    }

    const gapAfter = (item: Locator) => item.evaluate(node =>
      node.nextElementSibling!.getBoundingClientRect().top - node.getBoundingClientRect().bottom)
    const more = folder.getByRole('button', { name: 'Show more threads', exact: true })
    await expect(folderRows).toHaveCount(5)
    expect(await gapAfter(folder.getByRole('heading'))).toBeCloseTo(5.6, 1)
    const initialGap = await gapAfter(folderRows.first())
    expect(await gapAfter(folderRows.last())).toBeCloseTo(5.6, 1)

    await more.click()
    await expect(folderRows).toHaveCount(10)
    const nextPageGap = await gapAfter(folderRows.nth(4))
    expect(await gapAfter(folderRows.last())).toBeCloseTo(5.6, 1)

    await page.locator('#history-options summary').click()
    await page.getByRole('radio', { name: 'Threads', exact: true }).check()
    const regularRow = page.locator('#threads > .thread-row:has([data-thread-id="row-44"])')
    await expect(regularRow).toBeVisible()
    const regularGap = await gapAfter(regularRow)
    expect(regularGap).toBe(2)
    expect(initialGap).toBe(regularGap)
    expect(nextPageGap).toBe(regularGap)
  })

  for (const { sort, expected } of [
    { sort: 'recent', expected: ['/b', '/d', '/e', '/a', '/c', '/sqlite/main'] },
    { sort: 'path-asc', expected: ['/a', '/b', '/c', '/d', '/e', '/sqlite/main'] },
    { sort: 'path-desc', expected: ['/sqlite/main', '/e', '/d', '/c', '/b', '/a'] },
  ]) {
    test(`loads threads only for the first three displayed directories in ${sort} order`, async ({ page }) => {
      const directories = ['/a', '/b', '/c', '/d', '/e', '/sqlite/main'].map((cwd, index) => ({
        id: `directory-${index}`, cwd, name: `Conversation ${index}`, createdAt: 1, updatedAt: [20, 50, 10, 40, 30, 1][index],
      }))
      const fixture = await installFixture(page, [], directories)
      await page.addInitScript(sort => localStorage.setItem('codex-webui.v2.cwdOrder', sort), sort)
      await page.goto('/')
      const groups = page.locator('#threads .cwd-group')
      await expect(groups).toHaveCount(expected.length)
      await expect(groups.locator('[data-thread-id]')).toHaveCount(3)
      const displayed = await groups.evaluateAll(groups => groups.map(group => group.getAttribute('aria-label')))
      expect(displayed).toEqual(expected)
      expect(fixture.requests.filter(request => request.feature === 'directoryThreads').map(request => request.cwd))
        .toEqual(expected.slice(0, 3))
      await expect(page.getByRole('button', { name: 'Load threads', exact: true })).toHaveCount(3)
    })
  }

  test('loads later directories on demand and keeps unretrieved directories idle across sidebar updates', async ({ page }) => {
    const cwd = '/d'
    const directories = [
      ...['/a', '/b', '/c', '/f'].map(path => ({ id: path.slice(1), cwd: path, name: path, createdAt: 1 })),
      ...Array.from({ length: 11 }, (_, index) => ({ id: `d-${index}`, cwd, name: `Thread ${index}`, createdAt: index + 1 })),
      { id: 'archived-only', cwd: '/e', name: 'Archived', createdAt: 1, archived: true },
    ]
    const fixture = await installFixture(page, [], directories)
    await page.addInitScript(() => localStorage.setItem('codex-webui.v2.cwdOrder', 'path-asc'))
    await page.goto('/')
    const dir = (path: string) => page.locator('#threads').getByRole('region', { name: path, exact: true })
    const load = (path: string) => dir(path).getByRole('button', { name: 'Load threads', exact: true })
    const requests = () => fixture.requests.filter(request => request.feature === 'directoryThreads')
    const rows = dir(cwd).locator('[data-thread-id]')
    await expect(page.locator('#threads .cwd-group [data-thread-id]')).toHaveCount(3)
    expect(requests().map(request => request.cwd)).toEqual(['/a', '/b', '/c'])

    const loadThreads = load(cwd)
    await expect(loadThreads).toHaveAttribute('title', 'Load threads')
    await expect(loadThreads).toHaveAccessibleName('Load threads')
    await expect(loadThreads).toHaveText('')
    await expect(loadThreads).toHaveCSS('justify-self', 'end')
    const chevron = loadThreads.locator('.ui-icon')
    await expect(chevron).toBeVisible()
    await expect(chevron).toHaveCSS('mask-image', iconPath('chevron-down'))

    fixture.failDirectory(cwd)
    await loadThreads.press('Enter')
    const retry = dir(cwd).getByRole('button', { name: 'Retry loading threads' })
    await expect(retry).toBeFocused()
    await expect(rows).toHaveCount(0)
    await retry.press('Enter')
    await expect(rows).toHaveCount(5)
    await expect(rows.first()).toBeFocused()
    await dir(cwd).getByRole('button', { name: 'Show more threads' }).click()
    await expect(rows).toHaveCount(10)
    expect(requests().slice(3).map(request => [request.cwd, request.cursor])).toEqual([
      [cwd, null], [cwd, null], [cwd, [7000, 'd-6']],
    ])

    await load('/e').click()
    await expect(dir('/e').getByRole('button')).toHaveCount(0)
    await expect(dir('/e').getByRole('heading')).toBeVisible()
    expect(requests().at(-1)).toMatchObject({ cwd: '/e', cursor: null })

    await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
    await page.locator('#history-options summary').click()
    await page.locator('#cwd-order').selectOption('path-desc')
    const beforeSort = requests().length
    await page.locator('#thread-order').selectOption('created-asc')
    await expect(rows).toHaveCount(5)
    await expect(rows.first()).toHaveAttribute('data-thread-id', 'd-0')
    await expect.poll(() => requests().slice(beforeSort).map(request => request.cwd).sort())
      .toEqual(['/a', '/b', '/c', '/d', '/e'])
    await page.getByRole('radio', { name: 'Threads', exact: true }).check()
    await page.getByRole('radio', { name: 'Directories', exact: true }).check()
    await expect(load('/f')).toBeVisible()

    const beforeReconnect = requests().length
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await expect(dir(cwd).getByRole('button', { name: 'Refresh threads' })).toBeVisible()
    expect(requests()).toHaveLength(beforeReconnect)
    fixture.sockets.at(-1)!.send(JSON.stringify({ method: 'thread/started', params: {
      thread: { id: 'new-f', name: 'New F', cwd: '/f', createdAt: 3, status: { type: 'idle' } },
    } }))
    await expect(dir('/f').locator('[data-thread-id=new-f]')).toBeVisible()
    await expect(load('/f')).toBeVisible()
    expect(requests().some(request => request.cwd === '/f' || request.cwd === '/sqlite/main')).toBe(false)
  })

  test('directory search jumps to exact SQLite headings and loads offscreen threads', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 560 })
    const first = '/parent-a/api'
    const second = '/parent-z/api'
    const directoryRows = [
      ...Array.from({ length: 20 }, (_, index) => ({ id: `filler-${index}`, cwd: `/folder-${index}`, name: 'Filler',
        createdAt: index + 10, modelProvider: 'alpha' })),
      { id: 'first-api', cwd: first, name: 'First API thread', createdAt: 40, modelProvider: 'alpha' },
      { id: 'second-api', cwd: second, name: 'Second API thread', createdAt: 3, modelProvider: 'beta' },
    ]
    const fixture = await installFixture(page, [], directoryRows)
    fixture.delay('directoryPaths')
    await startInProjectsView(page)
    await page.goto('/#/thread/selected-thread')
    await expect(page.getByText('Restored conversation')).toBeVisible()
    const draft = page.getByRole('textbox', { name: 'Message' })
    await draft.fill('Keep the selected draft')
    const toggle = page.locator('#toggle-thread-search')
    await openSidebarOptions(page)
    await toggle.click()
    await page.getByLabel('Search scope').selectOption('directories')
    const search = page.getByRole('searchbox', { name: 'Search directories' })
    const results = page.getByRole('group', { name: 'Matching directories' })
    const candidate = (cwd: string) => results.getByRole('button', { name: `api ${cwd}`, exact: true })
    const group = (cwd: string) => page.locator('#threads').getByRole('region', { name: cwd, exact: true })
    const threadReads = () => fixture.requests.filter(request => request.feature === 'directoryThreads')
    await expect(results).toBeHidden()
    await search.fill('parent-a')
    await expect(page.locator('#directory-search-status')).toHaveText('Loading directories…')
    await expect.poll(fixture.hasDelayed).toBe(true)
    fixture.release()
    await expect(page.locator('#directory-search-status')).toHaveText('No matching directories.')
    await search.pressSequentially('pi')
    await search.fill('API')
    await expect(results.getByRole('button')).toHaveText([`api ${first}`, `api ${second}`])
    expect(fixture.requests.filter(request => request.feature === 'directoryPaths')).toHaveLength(1)
    expect(threadReads()).toEqual([])

    fixture.delay('directoryThreads')
    await candidate(first).click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(group(first).getByRole('heading')).toBeFocused()
    await expect.poll(fixture.hasDelayed).toBe(true)
    await expect(group(first).locator('[data-thread-id=first-api]')).toHaveCount(0)
    fixture.release()
    await expect(group(first).locator('[data-thread-id=first-api]')).toBeInViewport({ ratio: 1 })
    await expect(group(first).getByRole('heading')).toBeFocused()
    await expect(group(second).getByRole('button', { name: 'Load threads' })).toBeAttached()
    const before = threadReads().length

    await openSidebarOptions(page)
    await toggle.click()
    await page.locator('.sidebar-scroll').evaluate(node => { node.scrollTop = 0 })
    await expect(group(second).getByRole('heading')).not.toBeInViewport()
    await expect(search).toHaveValue('')
    await search.fill('api')
    await search.press('ArrowDown')
    await expect(candidate(first)).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(candidate(second)).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(group(second).getByRole('heading')).toBeFocused()
    await expect(group(second).getByRole('heading')).toBeInViewport({ ratio: 1 })
    await expect(group(second).locator('[data-thread-id=second-api]')).toBeInViewport({ ratio: 1 })
    expect(threadReads().slice(before).map(request => [request.cwd, request.cursor])).toEqual([[second, null]])
    await expect(page).toHaveURL(/#\/thread\/selected-thread$/)
    await expect(draft).toHaveValue('Keep the selected draft')
    expect(fixture.resumed).toEqual(['selected-thread'])

    await openSidebarOptions(page)
    await toggle.click()
    await search.fill('api')
    await expect(results.getByRole('button')).toHaveCount(2)
    const oldCandidate = await candidate(first).elementHandle()
    await page.getByRole('combobox', { name: 'Filter threads by provider' }).selectOption('beta')
    await expect(search).toHaveValue('')
    await expect(results).toBeHidden()
    await oldCandidate!.evaluate(button => button.click())
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(fixture.requests.some(request => request.feature === 'search' || request.feature === 'projectTitles')).toBe(false)
    expect(fixture.calls.some(call => call.method === 'thread/search' || call.method === 'thread/start')).toBe(false)
  })

  test('loads exact directory pages, keeps empty headings, and retries and paginates with the keyboard', async ({ page }) => {
    const main = '/sqlite/main'
    const other = '/other/main'
    const archiveOnly = '/archive/only'
    const mainRow = (index: number) => ({ id: `main-${index}`, name: index === 5 ? 'Zulu' : 'Same title',
      cwd: main, createdAt: 1, updatedAt: index === 5 ? 10 : 2, modelProvider: 'alpha' })
    const directoryRows = [
      ...Array.from({ length: 6 }, (_, index) => mainRow(index)),
      { ...mainRow(1), id: 'other', cwd: other, updatedAt: 4, modelProvider: 'beta' },
      { ...mainRow(1), id: 'archive-only', cwd: archiveOnly, archived: true },
    ]
    const fixture = await installFixture(page, [], directoryRows)
    fixture.failDirectory(other)
    await page.goto('/')
    const list = page.locator('#threads')
    const dir = (cwd: string) => list.getByRole('region', { name: cwd, exact: true })
    const order = () => list.locator('.cwd-group').evaluateAll(groups => groups.map(group => group.getAttribute('aria-label')))
    const ids = (cwd: string) => dir(cwd).locator('[data-thread-id]')
    const reads = () => fixture.requests.filter(request => request.feature === 'directoryThreads')
    const more = dir(main).getByRole('button', { name: 'Show more threads' })
    await expect(ids(main)).toHaveCount(5)
    await expect(ids(archiveOnly)).toHaveCount(0)
    await expect(dir(archiveOnly).getByRole('heading')).toBeVisible()
    await expect(page.getByRole('button', { name: 'More threads', exact: true })).toBeHidden()
    expect(reads()).toHaveLength(3)
    expect(fixture.requests.some(request => request.feature === 'ordinary')).toBe(false)
    const retry = dir(other).getByRole('button', { name: 'Retry loading threads' })
    await expect(dir(other)).toContainText('unavailable')
    await retry.focus()
    await retry.press('Enter')
    await expect(ids(other).first()).toBeFocused()
    expect(reads().slice(3).map(request => [request.cwd, request.cursor])).toEqual([[other, null]])
    expect(await order()).toEqual([main, other, archiveOnly])

    await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
    await page.locator('#history-options summary').click()
    await page.locator('#thread-order').selectOption('title-asc')
    await expect(ids(main).first()).toHaveAttribute('data-thread-id', 'main-0')
    await expect(ids(main).last()).toHaveAttribute('data-thread-id', 'main-4')
    expect(await order()).toEqual([main, other, archiveOnly])
    await page.locator('#cwd-order').selectOption('path-asc')
    expect(await order()).toEqual([archiveOnly, other, main])
    await page.locator('#cwd-order').selectOption('recent')

    const beforeMore = reads().length
    await more.focus()
    await more.press('Space')
    await expect(ids(main)).toHaveCount(6)
    await expect(ids(main).last()).toBeFocused()
    await expect(more).toHaveCount(0)
    expect(reads().slice(beforeMore).map(request => [request.cwd, request.cursor])).toEqual([[main, ['Same title', 'main-4']]])

    const filter = page.getByRole('combobox', { name: 'Filter threads by provider' })
    const beforeFilter = reads().length
    await filter.selectOption('beta')
    await expect(ids(main)).toHaveCount(0)
    await expect(ids(other)).toHaveCount(1)
    await expect.poll(() => order()).toEqual([other, archiveOnly, main])
    expect(reads().slice(beforeFilter).map(request => [request.cwd, request.cursor, request.modelProviders]))
      .toEqual([[other, null, ['beta']], [archiveOnly, null, ['beta']], [main, null, ['beta']]])
    expect(fixture.requests.filter(request => request.feature === 'directoryPaths').map(request => request.modelProviders))
      .toEqual([undefined, ['beta']])

    await filter.selectOption('alpha')
    await expect(more).toBeVisible()
    fixture.delay('directoryThreads')
    await more.click()
    await expect.poll(fixture.hasDelayed).toBe(true)
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expect.poll(() => fixture.sockets.length).toBe(2)
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    fixture.release()
    await expect(ids(main)).toHaveCount(5)
    await expect(dir(main).getByRole('button', { name: 'Refresh threads' })).toBeVisible()
    await dir(main).getByRole('button', { name: 'Refresh threads' }).click()
    await expect(more).toBeVisible()
    expect(reads().at(-1)).toMatchObject({ cwd: main, cursor: null, modelProviders: ['alpha'] })
    expect(fixture.fallback()).toEqual([])
  })

  test('updates only affected directory groups after a start, archive and pin change', async ({ page }) => {
    const main = '/sqlite/main'
    const initial = { id: 'existing', cwd: main, name: 'Existing', createdAt: 1 }
    const directoryRows: (CandidateRow & { archived?: boolean })[] = [initial]
    const fixture = await installFixture(page, [], directoryRows)
    await page.goto('/')
    await expect(page.locator('[data-thread-id=existing]')).toBeVisible()
    const readCwds = () => fixture.requests.filter(request => request.feature === 'directoryThreads').map(request => request.cwd)
    const notify = (method: string, params: object) => fixture.sockets[0].send(JSON.stringify({ method, params }))
    const row = { id: 'new', cwd: '/new', name: 'New', createdAt: 3, status: { type: 'idle' } }
    directoryRows.push(row)
    notify('thread/started', { thread: row })
    const dir = page.getByRole('region', { name: row.cwd, exact: true })
    const newThread = dir.locator('[data-thread-id=new]')
    await expect(newThread).toBeVisible()
    expect(readCwds()).toEqual([main])
    await dir.getByRole('button', { name: 'Load threads', exact: true }).click()
    await expect(dir.getByRole('button', { name: 'Load threads', exact: true })).toHaveCount(0)

    directoryRows[1] = { ...row, archived: true }
    notify('thread/archived', { threadId: row.id })
    await expect(newThread).toHaveCount(0)
    await expect(dir.getByRole('heading')).toBeVisible()
    directoryRows[1] = row
    notify('thread/unarchived', { threadId: row.id })
    await expect(newThread).toBeVisible()

    directoryRows[1] = { ...row, section: pin }
    notify('thread/section/changed', { threadId: row.id, sectionId: pin.id })
    await expect(newThread).toHaveCount(0)
    directoryRows[1] = row
    notify('thread/section/changed', { threadId: row.id, sectionId: null })
    await expect(newThread).toBeVisible()
    expect(readCwds()[0]).toBe(main)
    expect(new Set(readCwds().slice(1))).toEqual(new Set([row.cwd]))
    expect(fixture.requests.some(request => request.feature === 'ordinary' && !request.includedThreadIds)).toBe(false)
  })

  test('retries a directory enumeration read error and uses native grouping when the feature is unsupported', async ({ page }) => {
    const fixture = await installFixture(page, ['directoryThreads', 'ordinary'])
    fixture.failDirectoryPaths(true)
    await page.goto('/')
    const retry = page.getByRole('button', { name: 'Retry loading directories' })
    await expect(retry).toBeVisible()
    await expect(page.locator('#thread-list-feedback')).toContainText('unavailable')
    expect(fixture.fallback()).toEqual([])

    fixture.failDirectoryPaths(false)
    await retry.click()
    await expect(page.getByRole('region', { name: '/native', exact: true })
      .locator('[data-thread-id=legacy-member]')).toBeVisible()
    expect(fixture.fallback().map(call => call.method)).toEqual(['thread/list'])
    expect(fixture.requests.filter(request => request.feature === 'directoryPaths')).toHaveLength(2)
  })

  test('uses the native API only for missing features and probes again on refresh after reconnect', { tag: '@connection' }, async ({ page }) => {
    const fixture = await installFixture(page, ['projects', 'projectMembers'])
    await startInProjectsView(page)
    await page.goto('/')
    await expect(workspace(page)).toBeVisible()
    await expand(page)
    await expect(workspace(page).locator('[data-thread-id=legacy-member]')).toBeVisible()
    expect(fixture.fallback().map(call => [call.method, call.params.projectId])).toEqual([
      ['project/list', undefined], ['thread/list', project.id],
    ])
    fixture.upgrade()
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Save and Connect' }).click()
    await expect.poll(() => fixture.sockets.length).toBe(2)
    await expect(page.locator('#thread-list-feedback')).toContainText('may have changed')
    await expect(workspace(page).locator('[data-thread-id=legacy-member]')).toBeVisible()
    await (await openListOptions(page)).getByRole('button', { name: 'Refresh list', exact: true }).click()
    await expect(members(page)).toHaveCount(40)
    expect(fixture.fallback()).toHaveLength(2)
  })

  test('uses native section discovery and receipt enrichment while keeping SQLite rows and cursors', async ({ page }) => {
    const fixture = await installFixture(page, ['pinned', 'receipts'])
    await startInProjectsView(page)
    await page.goto('/')
    await expect(page.locator('#threads [data-thread-id=pin]')).toContainText('Pinned fixture')
    await expect(members(page).first()).toHaveAccessibleName('Unread Same title /sqlite/main')
    await page.getByRole('button', { name: 'More threads', exact: true }).click()
    await expect(members(page)).toHaveCount(45)
    expect(fixture.fallback().map(({ method }) => method).sort()).toEqual([
      'thread/list', 'thread/list', 'threadSection/list',
    ])
    expect(fixture.fallback().filter(({ method }) => method === 'thread/list')
      .map(({ params }) => (params.includedThreadIds as string[]).length)).toEqual([40, 6])
    expect(fixture.requests.filter(request => request.feature === 'ordinary').map(request => request.cursor))
      .toEqual([null, [2000, 'row-05']])
  })

  test('collects only SQLite candidates across native pages and stops after the last match', async ({ page }) => {
    const fixture = await installFixture(page, ['membership'])
    fixture.delay('pinnedMembers')
    await startInProjectsView(page)
    await page.goto('/')
    await expect.poll(fixture.hasDelayed).toBe(true)
    await expect(members(page)).toHaveCount(40)
    await expect(members(page).first()).toHaveAccessibleName('Unread Same title /sqlite/main')
    await expect(members(page).first()).toHaveAttribute('data-thread-id', 'row-44')
    await expect(members(page).last()).toHaveAttribute('data-thread-id', 'row-05')
    await expect(workspace(page).locator('[data-thread-id=row-42]').getByAltText('Unread', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'More threads', exact: true }).click()
    await expect(members(page)).toHaveCount(45)
    await expect(members(page).last()).toHaveAttribute('data-thread-id', 'row-00')
    await expect(page.locator('#threads [data-thread-id=pin], #threads [data-thread-id=outside-candidate]')).toHaveCount(0)
    fixture.release()
    await expect(page.locator('#threads [data-thread-id=pin]')).toContainText('Pinned fixture')

    const filters = { limit: 40, archived: false, modelProviders: [], sortKey: 'updated_at', sortDirection: 'desc' }
    const firstIds = rows.slice(5).reverse().map(row => row.id)
    const lastIds = [...rows.slice(0, 5).reverse(), pinned].map(row => row.id)
    expect(fixture.fallback().map(({ method, params }) => [method, params])).toEqual([
      ['thread/list', { ...filters, includedThreadIds: firstIds, cursor: null }],
      ['thread/list', { ...filters, includedThreadIds: firstIds, cursor: 'candidate-page' }],
      ['thread/list', { ...filters, includedThreadIds: lastIds, cursor: null }],
      ['thread/list', { ...filters, includedThreadIds: lastIds, cursor: 'candidate-page' }],
    ])
    expect(fixture.requests.filter(request => request.feature === 'ordinary').map(request => request.cursor))
      .toEqual([null, [2000, 'row-05']])
  })

  test('shows automation rows and limits read actions to user and legacy rows without supplemental lists', async ({ page }) => {
    const fixture = await installFixture(page)
    await startInProjectsView(page)
    await page.goto('/')
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    const actions = page.locator('#thread-actions-dialog')
    const openActions = async (id: string) => {
      await workspace(page).locator(`[data-action-thread=${id}]`).click()
      await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
    }
    const readCalls = () => fixture.calls.filter(call => call.method === 'thread/readState/update')
      .map(call => call.params)

    for (const id of ['row-42', 'row-38']) {
      const row = workspace(page).locator(`[data-thread-id=${id}]`)
      await expect(row).toBeVisible()
      await expect(row.getByAltText('Unread', { exact: true })).toHaveCount(0)
      await openActions(id)
      await expect(actions.getByRole('button', { name: 'Mark as read', exact: true })).toHaveCount(0)
      await expect(actions.getByRole('button', { name: 'Mark as unread', exact: true })).toHaveCount(0)
      await actions.getByRole('button', { name: 'Close' }).click()
    }
    expect(readCalls()).toEqual([])

    const targets = [
      { id: 'row-44', operation: 'read', revision: 'receipt' },
      { id: 'row-39', operation: 'read', revision: 'legacy-receipt' },
      { id: 'row-41', operation: 'unread', revision: 'initial:row-41' },
      { id: 'row-40', operation: 'unread', revision: 'initial:row-40' },
    ]
    for (const { id, operation } of targets) {
      const row = workspace(page).locator(`[data-thread-id=${id}]`)
      if (operation === 'read') await expect(row.getByAltText('Unread', { exact: true })).toBeVisible()
      else await expect(row.getByAltText('Unread', { exact: true })).toHaveCount(0)
      await openActions(id)
      await actions.getByRole('button', { name: `Mark as ${operation}`, exact: true }).click()
      if (operation === 'read') await expect(row.getByAltText('Unread', { exact: true })).toHaveCount(0)
      else await expect(row.getByAltText('Unread', { exact: true })).toBeVisible()
      await actions.getByRole('button', { name: 'Close' }).click()
    }
    expect(readCalls()).toEqual(targets.map(({ id, operation, revision }) =>
      ({ threadId: id, operation: { type: operation }, expectedRevision: revision })))
    expect(fixture.fallback()).toEqual([])
  })

  test('uses native receipt eligibility when the old SQLite schema lacks thread_source', async ({ page }) => {
    const fixture = await installFixture(page, ['thread_source'])
    await startInProjectsView(page)
    await page.goto('/')
    await expect(members(page).first()).toHaveAccessibleName('Unread Same title /sqlite/main')
    const row = workspace(page).locator('[data-thread-id=row-42]')
    await expect(row).toBeVisible()
    await expect(row.getByAltText('Unread', { exact: true })).toHaveCount(0)
    await workspace(page).locator('[data-action-thread=row-42]').click()
    await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
    await expect(page.locator('#thread-actions-dialog').getByRole('button', { name: /Mark as (un)?read/ })).toHaveCount(0)
    expect(fixture.fallback().map(call => call.method)).toEqual(['thread/list'])
  })

  test('retries read failures and preserves notifications that arrive during an older page', async ({ page }) => {
    const fixture = await installFixture(page)
    fixture.fail(true)
    await startInProjectsView(page)
    await page.goto('/')
    await expect(page.getByText(/SQLite sidebar database is unavailable/)).toBeVisible()
    expect(fixture.fallback()).toEqual([])
    fixture.fail(false)
    await page.getByRole('button', { name: 'Retry loading threads' }).click()
    await expect(members(page).first().getByAltText('Unread', { exact: true })).toBeVisible()

    fixture.delay()
    await expand(page)
    await expect.poll(fixture.hasDelayed).toBe(true)
    const socket = fixture.sockets.at(-1)!
    const notify = (method: string, params: object) => socket.send(JSON.stringify({ method, params }))
    notify('thread/name/updated', { threadId: 'row-44', threadName: 'New name' })
    notify('thread/readState/changed', { threadId: 'row-44', readState: { firstUnread: null, revision: 'new' } })
    notify('thread/project/updated', { threadId: 'row-42', projectId: null })
    await expect(members(page).first()).toContainText('New name')
    fixture.release()
    await expect(workspace(page).getByRole('button', { name: 'More project threads' })).toBeVisible()
    await expect(members(page).first()).toContainText('New name')
    await expect(members(page).first().getByAltText('Unread', { exact: true })).toHaveCount(0)
    await expect(workspace(page).locator('[data-thread-id=row-42]')).toHaveCount(0)
    expect(fixture.fallback()).toEqual([])
  })

  test('ignores ephemeral thread starts in the sidebar and displays subsequent regular starts', async ({ page }) => {
    const fixture = await installFixture(page)
    await startInProjectsView(page)
    await page.goto('/')
    await expect(members(page).first()).toHaveAttribute('data-thread-id', 'row-44')
    const sidebar = page.locator('#threads')
    const rows = sidebar.locator('[data-thread-id]')
    const rowIds = () => rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-thread-id')))
    const initialIds = await rowIds()
    const socket = fixture.sockets.at(-1)!
    const notify = (method: string, params: object) => socket.send(JSON.stringify({ method, params }))
    const started = { cwd: '/sqlite/main', createdAt: 3, updatedAt: 3, status: { type: 'idle' } }

    notify('thread/started', { thread: { ...started, id: 'temporary', name: 'Temporary thread', ephemeral: true } })
    // The rename confirms the browser has processed the preceding WebSocket frame.
    notify('thread/name/updated', { threadId: 'row-44', threadName: 'Renamed thread' })
    await expect(sidebar.locator('[data-thread-id=row-44]')).toContainText('Renamed thread')
    expect(await rowIds()).toEqual(initialIds)

    notify('thread/started', { thread: { ...started, id: 'regular', name: 'Regular thread', ephemeral: false } })
    notify('thread/started', { thread: { ...started, id: 'unspecified', name: 'Thread without flag' } })
    await expect(sidebar.locator('[data-thread-id=regular]')).toBeVisible()
    await expect(sidebar.locator('[data-thread-id=unspecified]')).toBeVisible()
    await expect(sidebar.locator('[data-thread-id=temporary]')).toHaveCount(0)
  })

  test('keeps newly started rows in the selected date order', async ({ page }) => {
    const fixture = await installFixture(page)
    await page.goto('/')
    await page.locator('#history-options summary').click()
    await page.getByRole('radio', { name: 'Threads', exact: true }).check()
    await page.getByLabel('Thread sort order').selectOption('updated-asc')
    const rows = page.locator('#threads [data-thread-id^="row-"]')
    await expect(rows.first()).toHaveAttribute('data-thread-id', 'row-00')
    fixture.sockets.at(-1)!.send(JSON.stringify({ method: 'thread/started', params: { thread: {
      id: 'row-live', name: 'New thread', cwd: '/sqlite/main', createdAt: 3, updatedAt: 3,
      status: { type: 'idle' },
    } } }))
    await expect(rows.last()).toHaveAttribute('data-thread-id', 'row-live')

    await page.getByLabel('Thread sort order').selectOption('title-desc')
    await expect(rows.first()).toHaveAttribute('data-thread-id', 'row-44')
    await page.getByRole('button', { name: 'More threads', exact: true }).click()
    await expect(rows.nth(-2)).toHaveAttribute('data-thread-id', 'row-00')
    expect(fixture.fallback()).toEqual([])
  })
})
