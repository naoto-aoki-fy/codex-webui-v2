import type { AppState } from '../state/app.ts'
import type { SkillList, SkillRow } from '../state/skills.ts'
import { byId } from './elements.ts'
import { element, setText } from './text-block.ts'

function line(text = '') {
  const node = element('p')
  node.textContent = text
  return node
}

function statusLine() {
  const node = line()
  node.setAttribute('role', 'status')
  return node
}

function button(label: string, run: () => void) {
  const node = element('button')
  node.type = 'button'
  node.textContent = label
  node.onclick = run
  return node
}

function skillDescription(row: SkillRow) {
  return row.description || 'No description provided.'
}

function skillMetadata(row: SkillRow) {
  return `Scope · ${row.scope} · Path · ${row.path} · Plugin · ${row.pluginId ?? 'None reported'}`
}

function settingRow(initial: SkillRow, change: (row: SkillRow) => void) {
  let row = initial
  const detail = element('details')
  detail.dataset.skill = initial.path
  const title = element('summary')
  const name = element('span')
  const state = element('span')
  title.append(name, state)
  const description = line()
  const metadata = line()
  const toggle = element('button')
  toggle.type = 'button'
  toggle.onclick = event => {
    // Stable rows keep the second click of a double-click on the same button,
    // even when the first click has already been acknowledged and refreshed.
    if (event.detail <= 1 && toggle.getAttribute('aria-disabled') !== 'true') change(row)
  }
  detail.append(title, description, metadata, toggle)
  return {
    detail, toggle,
    render(next: SkillRow) {
      row = next
      setText(name, row.name)
      setText(state, row.enabled ? ' · Enabled' : ' · Disabled')
      setText(description, skillDescription(row))
      setText(metadata, skillMetadata(row))
      const verb = row.enabled ? 'Disable' : 'Enable'
      setText(toggle, `${verb} skill`)
      toggle.setAttribute('aria-label', `${verb} ${row.name} at ${row.path}`)
    },
  }
}

function listStatus(list: SkillList | undefined, enabledOnly = false) {
  const state = list?.detail.state
  if (state === 'loading') return 'Loading skills…'
  if (state === 'unsupported') return 'This App Server does not support skill listing.'
  if (state === 'error') return 'Could not retrieve skills. Refresh skills to try again.'
  if (state !== 'ready') return ''
  const messages: string[] = []
  if (!list?.rows.some(row => !enabledOnly || row.enabled)) messages.push(enabledOnly ? 'No enabled skills reported.' : 'No skills reported.')
  if (list?.groups.some(group => group.errors > 0)) messages.push('Some skill locations could not be read.')
  return messages.join(' ')
}

export function mountSkillSettings(app: AppState, host: HTMLElement, visible: () => boolean, getList: () => SkillList | undefined) {
  const node = element('details', 'skill-settings')
  const summary = element('summary')
  summary.textContent = 'Skills'
  const location = line()
  const note = line('Skill settings are saved to the connected server.')
  const status = statusLine()
  const feedback = statusLine()
  const rows = element('div')
  let owner: SkillList | undefined
  let shown: SkillList['detail']['value']
  const sections = new Map<string, { node: HTMLElement; rows: Map<string, ReturnType<typeof settingRow>> }>()
  const refresh = button('Refresh skills', () => { if (visible()) void owner?.read() })
  node.append(summary, location, note, status, feedback, rows, refresh)
  host.append(node)
  node.ontoggle = () => render()

  function render() {
    const list = visible() ? getList() : undefined
    if (owner !== list) {
      shown = undefined
      sections.clear()
      rows.replaceChildren()
    }
    owner = list
    if (!node.open) return
    setText(location, list?.cwd && !list.groups.length ? `Working directory · ${list.cwd}` : '')
    location.hidden = !location.textContent
    const catalogs = list ? app.skillCatalogs : undefined
    setText(status, list ? listStatus(list) : app.connection === 'connected'
      ? 'Thread working directory unavailable.' : 'Connect to App Server to view skills.')
    status.hidden = !status.textContent
    setText(feedback, catalogs?.writeUnsupported ? 'This App Server does not support changing skill settings.' : list?.feedback ?? '')
    feedback.hidden = !feedback.textContent
    refresh.disabled = !list || list.detail.state === 'loading' || !!catalogs?.changing
    if (list?.detail.value && shown !== list.detail.value) {
      shown = list.detail.value
      const directories = new Set<string>()
      for (const group of list.groups) {
        directories.add(group.cwd)
        let section = sections.get(group.cwd)
        if (!section) {
          const node = element('section')
          node.append(line(`Working directory · ${group.cwd}`))
          rows.append(node)
          section = { node, rows: new Map() }
          sections.set(group.cwd, section)
        }
        const paths = new Set<string>()
        for (const row of group.skills) {
          paths.add(row.path)
          let entry = section.rows.get(row.path)
          if (!entry) {
            entry = settingRow(row, current => {
              if (visible() && node.open && owner === list) void catalogs?.write(list, current, !current.enabled)
            })
            section.rows.set(row.path, entry)
            section.node.append(entry.detail)
          }
          entry.render(row)
        }
        for (const [path, entry] of section.rows) {
          if (paths.has(path)) continue
          entry.detail.remove()
          section.rows.delete(path)
        }
      }
      for (const [cwd, section] of sections) {
        if (directories.has(cwd)) continue
        section.node.remove()
        sections.delete(cwd)
      }
    }
    const disabled = String(!list || !catalogs?.canChange(list))
    for (const section of sections.values()) {
      for (const entry of section.rows.values()) entry.toggle.setAttribute('aria-disabled', disabled)
    }
    if (!catalogs?.changing) void list?.open()
  }

  return { node, render }
}

const skillStatus = {
  checking: 'Checking availability…',
  disabled: 'Disabled. Remove this skill or re-enable it before sending.',
  deleted: 'Deleted or no longer listed. Remove this skill before sending.',
  unavailable: 'Availability could not be verified. Refresh skills or remove this skill before sending.',
  enabled: '',
}

export function mountComposerSkills(app: AppState, menu: HTMLDetailsElement) {
  const trigger = byId<HTMLButtonElement>('add-skills')
  const dialog = byId<HTMLDialogElement>('add-skills-dialog')
  const location = byId('add-skills-location')
  const search = byId<HTMLInputElement>('add-skills-search')
  const status = byId('add-skills-status')
  const results = byId('add-skills-results')
  const refresh = byId<HTMLButtonElement>('refresh-composer-skills')
  const group = byId('composer-skills')
  const chips = byId('draft-skills')
  let owner: SkillList | undefined
  let shown: SkillList['detail']['value']
  let choices: { entry: HTMLElement; input: HTMLInputElement; searchFields: string[] }[] = []
  let draftSignature = ''

  trigger.onclick = () => {
    if (!menu.open || trigger.disabled) return
    const list = app.threadSkills
    if (!list || !app.canAttach) return
    menu.open = false
    menu.querySelector('summary')?.focus()
    owner = list
    search.value = ''
    dialog.showModal()
    renderDialog(list)
  }
  refresh.onclick = () => { if (dialog.open) void owner?.read() }
  search.oninput = () => { if (dialog.open && owner) filterChoices(owner) }

  function filterChoices(list: SkillList) {
    const query = search.value.trim().toLowerCase()
    let hasMatches = false
    for (const { entry, searchFields } of choices) {
      entry.hidden = !!query && !searchFields.some(value => value.includes(query))
      if (!entry.hidden) hasMatches = true
    }
    const message = listStatus(list, true)
    const noMatches = list.detail.state === 'ready' && choices.length > 0 && !hasMatches
    setText(status, noMatches ? `${message} No matching skills.`.trim() : message)
    status.hidden = !status.textContent
  }

  function renderDialog(list: SkillList) {
    setText(location, `Working directory · ${list.cwd}`)
    const changing = !!app.skillCatalogs?.changing
    refresh.disabled = list.detail.state === 'loading' || changing
    let focus: string | undefined
    if (shown !== list.detail.value) {
      shown = list.detail.value
      focus = choices.find(({ input }) => input === document.activeElement)?.input.value
      const enabled = new Map(list.rows.filter(row => row.enabled).map(row => [row.path, row]))
      choices = Array.from(enabled.values(), row => {
        const entry = element('div', 'skill-choice')
        const label = element('label')
        const input = element('input')
        input.type = 'checkbox'
        input.value = row.path
        input.setAttribute('aria-label', `${row.name} at ${row.path}`)
        input.onchange = () => {
          if (dialog.open && owner === list && list.current()) app.setDraftSkill(row.path, input.checked, list)
          input.checked = app.draftSkills.some(skill => skill.path === row.path)
        }
        label.append(input, ` ${row.name} · Enabled · ${row.path}`)
        const details = element('details')
        const title = element('summary')
        title.textContent = 'Skill details'
        details.append(title, line(skillDescription(row)), line(skillMetadata(row)))
        entry.append(label, details)
        const searchFields = [row.name, row.description ?? '', row.path].map(value => value.toLowerCase())
        return { entry, input, searchFields }
      })
      results.replaceChildren(...choices.map(({ entry }) => entry))
    }
    filterChoices(list)
    const selected = new Set(app.draftSkills.map(skill => skill.path))
    for (const { input } of choices) {
      input.checked = selected.has(input.value)
      input.disabled = changing || list.detail.state !== 'ready'
    }
    if (focus) (choices.find(({ entry, input }) => !entry.hidden && input.value === focus)?.input ?? refresh).focus()
    if (!changing) void list.open()
  }

  return (newThread: boolean) => {
    const list = !newThread && app.canAttach ? app.threadSkills : undefined
    trigger.hidden = newThread
    trigger.disabled = !list
    if (!dialog.open || list !== owner) {
      if (dialog.open) dialog.close()
      if (owner) results.replaceChildren()
      owner = shown = undefined
      choices = []
    } else if (list) renderDialog(list)

    const id = app.activeId
    const skills = newThread ? [] : app.draftSkillStatus
    const signature = JSON.stringify([id, skills])
    if (signature === draftSignature) return
    draftSignature = signature
    group.hidden = !skills.length
    const focused = chips.contains(document.activeElement)
    const removeButtons: HTMLButtonElement[] = []
    chips.replaceChildren(...skills.map(skill => {
      const chip = element('li', 'attachment-chip')
      const name = element('span')
      name.textContent = `${skill.name} · ${skill.path}`
      const remove = button('Remove', () => {
        if (app.activeId === id && !group.hidden) app.setDraftSkill(skill.path, false)
      })
      remove.setAttribute('aria-label', `Remove ${skill.name} at ${skill.path}`)
      removeButtons.push(remove)
      chip.append(name, remove)
      if (skillStatus[skill.status]) chip.append(line(skillStatus[skill.status]))
      return chip
    }))
    if (focused) (removeButtons[0] ?? byId('draft')).focus()
  }
}
