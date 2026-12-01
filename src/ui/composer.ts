import type { ModeKind } from '../protocol/generated/ModeKind.ts'
import type { AppState } from '../state/app.ts'
import { byId, options } from './elements.ts'
import { standby } from './standby.ts'
import type { MenuCloseReason, ModelPickerLog } from './model-picker-log.ts'
import { element, setText } from './text-block.ts'

function mountPicker(id: string, label: string, defaultSelect: HTMLSelectElement, tools: HTMLDetailsElement,
  diagnostics?: { log: ModelPickerLog; readSavedModel: () => string | undefined }) {
  let select = defaultSelect
  const trigger = byId<HTMLButtonElement>(id)
  const caption = trigger.querySelector('span')!
  const menu = byId(trigger.getAttribute('aria-controls')!)
  const log = diagnostics?.log
  log?.observe(trigger, trigger, menu)
  let choices = ''
  let displayedModel: string | undefined
  let layoutFrame: number | undefined
  const actions = menu.parentElement!
  const composer = actions.closest('form')!
  const main = actions.closest('main')!

  function layoutMenu() {
    const viewport = window.visualViewport
    const container = main.getBoundingClientRect()
    const origin = actions.getBoundingClientRect().left
    const gutter = 8
    const left = Math.max(container.left, viewport?.offsetLeft ?? 0) + gutter
    const right = Math.min(container.right, (viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth)) - gutter
    const maxWidth = Math.max(1, Math.floor(right - left))
    const maxHeight = Math.max(1, Math.floor(menu.getBoundingClientRect().bottom - (viewport?.offsetTop ?? 0) - gutter))
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
    const singleWidth = Math.min(maxWidth, 20 * rem)
    const maxColumns = Math.max(1, Math.min(menu.childElementCount, Math.floor(maxWidth / (7.5 * rem))))
    const scrollTop = menu.scrollTop
    menu.style.maxHeight = `${maxHeight}px`
    menu.style.overflowY = 'hidden'

    function place(columns: number, width: number) {
      menu.style.width = `${width}px`
      menu.style.left = `${Math.max(left, Math.min(origin, right - width)) - origin}px`
      menu.style.setProperty('--picker-columns', String(columns))
      return menu.scrollHeight - menu.clientHeight
    }

    let best = { columns: 1, width: singleWidth, overflow: Infinity }
    for (let columns = 1; columns <= maxColumns; columns++) {
      const width = columns === 1 ? singleWidth : Math.min(maxWidth, Math.max(singleWidth, columns * 16 * rem))
      const overflow = place(columns, width)
      if (overflow < best.overflow) best = { columns, width, overflow }
      if (overflow <= 1) break
      if (width < maxWidth) {
        const wideOverflow = place(columns, maxWidth)
        if (wideOverflow < best.overflow) best = { columns, width: maxWidth, overflow: wideOverflow }
        if (wideOverflow <= 1) break
      }
    }
    place(best.columns, best.width)
    if (best.overflow > 1) {
      menu.style.overflowY = 'auto'
      menu.scrollTop = scrollTop
      const focused = document.activeElement
      if (focused instanceof HTMLElement && menu.contains(focused)) focused.scrollIntoView({ block: 'nearest' })
    }
  }

  function scheduleLayout() {
    if (standby.active || menu.hidden || layoutFrame !== undefined) return
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = undefined
      if (!standby.active && !menu.hidden) layoutMenu()
    })
  }

  const observer = new ResizeObserver(scheduleLayout)
  observer.observe(actions)
  observer.observe(composer)
  window.addEventListener('resize', scheduleLayout)
  window.visualViewport?.addEventListener('resize', scheduleLayout)
  window.visualViewport?.addEventListener('scroll', scheduleLayout)

  function close(reason: MenuCloseReason, focus = false) {
    if (menu.hidden) return
    menu.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    log?.closed(reason)
    if (focus) trigger.focus()
  }

  trigger.onclick = () => {
    if (!menu.hidden) return close('button-click')
    tools.open = false
    menu.hidden = false
    layoutMenu()
    trigger.setAttribute('aria-expanded', 'true')
    log?.opened(select.value, displayedModel)
    const choice = menu.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? menu.querySelector('button')
    choice?.focus()
  }
  trigger.onkeydown = menu.onkeydown = event => {
    if (event.key !== 'Escape' || menu.hidden) return
    event.preventDefault()
    close('escape', true)
  }
  const dismissOutside = (event: Event) => {
    if (event.target instanceof Node && !menu.contains(event.target) && !trigger.contains(event.target)) {
      close(event.type === 'pointerdown' ? 'outside-pointerdown' : 'outside-focus')
    }
  }
  // A touch can blur a candidate before its click without moving focus to a new target.
  document.addEventListener('pointerdown', dismissOutside, true)
  document.addEventListener('focusin', dismissOutside, true)

  return {
    close,
    render(value?: string, displayed?: string, source = defaultSelect, titleValue = value) {
      select = source
      const title = titleValue ? `${label}: ${titleValue}` : label
      setText(caption, value || label)
      displayedModel = value ? displayed : undefined
      trigger.title = title
      trigger.setAttribute('aria-label', title)
      trigger.disabled = select.disabled || !select.options.length
      if (trigger.disabled) close('disabled')
      const options = Array.from(select.options)
      const signature = JSON.stringify(options.map(option => [option.value, option.label]))
      if (choices !== signature) {
        close('choices-changed')
        choices = signature
        menu.replaceChildren(...options.map(option => {
          const choice = element('button')
          choice.type = 'button'
          choice.textContent = option.label
          choice.value = option.value
          log?.observe(choice, trigger, menu)
          choice.onclick = () => {
            const outcome = menu.hidden ? 'menu-closed'
              : trigger.disabled || select.disabled || choice.parentElement !== menu ? 'unavailable' : 'proceeded'
            log?.candidateClick(choice.value, select.value, outcome)
            if (outcome !== 'proceeded') return
            close('candidate-selection', true)
            select.value = choice.value
            log?.changed(select.value)
            select.dispatchEvent(new Event('change'))
            if (diagnostics?.log.recording) diagnostics.log.selectionResult(diagnostics.readSavedModel(), displayedModel)
          }
          return choice
        }))
      }
      for (const choice of menu.querySelectorAll('button')) {
        choice.setAttribute('aria-pressed', String(choice.value === select.value))
      }
    },
  }
}

export function mountComposerSettings(app: AppState, modelLog: ModelPickerLog,
  newModel: () => string | undefined, creatingThread: () => boolean,
) {
  const trigger = byId<HTMLButtonElement>('composer-settings')
  const dialog = byId<HTMLDialogElement>('composer-dialog')
  const model = byId<HTMLSelectElement>('composer-model')
  const effort = byId<HTMLSelectElement>('composer-effort')
  const mode = byId<HTMLSelectElement>('composer-mode')
  const planMode = byId<HTMLButtonElement>('composer-plan-mode')
  const planCheck = planMode.querySelector<HTMLSpanElement>('.icon-check')!
  const planLabel = byId('composer-plan-label')
  const tier = byId<HTMLSelectElement>('composer-tier')
  const retry = byId<HTMLButtonElement>('retry-models')

  const tools = byId<HTMLDetailsElement>('composer-tools')
  const toolsTrigger = tools.querySelector('summary')!
  const providerTrigger = byId<HTMLButtonElement>('pick-provider')
  const providerPicker = mountPicker('pick-provider', 'Model Provider', byId('new-thread-provider'), tools)
  const modelPicker = mountPicker('pick-model', 'Model', model, tools, {
    log: modelLog, readSavedModel: () => creatingThread() ? newModel() : app.composerModelPreference,
  })
  const effortPicker = mountPicker('pick-effort', 'Reasoning effort', effort, tools)
  trigger.onclick = () => {
    render()
    dialog.showModal()
  }
  dialog.addEventListener('close', () => {
    if (!standby.active && !dialog.open && tools.open) {
      tools.open = false
      toolsTrigger.focus({ preventScroll: true })
    }
  })
  retry.onclick = () => { void app.retryModels() }
  model.onchange = () => app.updateComposer({ modelId: model.value || undefined })
  mode.onchange = () => app.updateComposer({ mode: (mode.value || undefined) as ModeKind | undefined })
  tier.onchange = () => app.updateComposer({ serviceTier: tier.value || undefined })

  function render() {
    providerPicker.close('composer-view')
    providerTrigger.hidden = true
    const active = app.active
    const enabled = !!active?.ready && app.connection === 'connected'
    trigger.disabled = !enabled
    if (!enabled && dialog.open) dialog.close()
    const current = app.composerSettings
    const { models = [], status } = app.catalog ?? {}
    const effective = active?.execution
    const provider = app.activeProvider
    const providerInfo = byId('composer-provider')
    providerInfo.hidden = !provider
    providerInfo.textContent = provider
      ? `${app.providerLabel(provider)} · Start a new conversation to use a different provider.` : ''
    const serverDefault = models.find(model => model.isDefault)
    const inherited = models.find(model => model.model === effective?.model)
    const automatic = effective?.model
      ? `Automatic (${inherited?.displayName ?? effective.model})` : 'Automatic'
    const selectedModel = current.preferredModel?.id ?? ''
    options(model, [
      { label: automatic, value: '' },
      ...models.map(model => ({
        label: model.isDefault ? `${model.displayName} (server default)` : model.displayName, value: model.id,
      })),
    ], selectedModel)
    const modelText = current.model && [current.model.description, current.model.availabilityNux?.message]
      .filter(Boolean).join(' ')
    byId('composer-model-info').textContent = app.activeProviderIssue || (status === 'loading' ? 'Loading model catalog…'
      : status === 'error' ? (current.selectedMode === 'plan' ? 'Model catalog unavailable.'
        : 'Model catalog unavailable. You can send using the thread’s settings.')
        : !status ? 'Model catalog unavailable.'
          : !models.length ? 'App Server advertised no selectable models.'
            : modelText || (serverDefault ? `Server default is ${serverDefault.displayName}.` : ''))
    model.disabled = !enabled || !models.length || !!current.preset?.model
    retry.hidden = status !== 'error' && !current.planNeedsModel
    retry.textContent = current.planNeedsModel ? 'Refetch model catalog' : 'Retry model catalog'

    byId('composer-effort-field').hidden = !current.efforts.length
    const hasDefault = !!current.defaultEffort
    const effortChoices = [
      { label: 'Automatic', value: '' },
      ...(hasDefault ? [{ label: `Model default (${current.defaultEffort})`, value: 'default' }] : []),
      ...current.efforts.map(({ reasoningEffort }, index) => ({ label: reasoningEffort, value: String(index) })),
    ]
    const effortIndex = current.efforts.findIndex(option => option.reasoningEffort === current.effort)
    options(effort, effortChoices, current.effort === null ? 'default' : effortIndex < 0 ? '' : String(effortIndex))
    effort.onchange = () => {
      const selected = current.efforts[Number(effort.value)]
      app.updateComposer({ effort: effort.value === '' ? undefined : effort.value === 'default' ? null : selected?.reasoningEffort })
    }
    effort.disabled = !enabled || !current.efforts.length
    const effortValue = current.settings.collaborationMode?.settings.reasoning_effort
      ?? current.settings.effort ?? effective?.effort
    byId('composer-effort-info').textContent =
      current.efforts.find(option => option.reasoningEffort === effortValue)?.description ?? ''

    const modeLabel = current.choices.find(preset => preset.mode === effective?.mode)?.name ?? effective?.mode
    const selectedPlan = current.selectedMode === 'plan'
    options(mode, [
      { label: modeLabel ? `Automatic (${modeLabel})` : 'Automatic', value: '' },
      ...current.choices.map(choice => ({ label: choice.name, value: choice.mode! })),
      ...(selectedPlan && current.preset?.mode !== 'plan' ? [{ label: 'Plan', value: 'plan' }] : []),
    ], selectedPlan ? 'plan' : current.preset?.mode ?? '')
    mode.disabled = !enabled || (!selectedPlan && (!current.choices.length || !(current.model?.model ?? effective?.model)))
    const planEnabled = selectedPlan || (current.settings.collaborationMode?.mode ?? effective?.mode) === 'plan'
    const targetMode = planEnabled ? 'default' : 'plan'
    planMode.setAttribute('aria-pressed', String(planEnabled))
    planCheck.hidden = planLabel.hidden = !planEnabled
    planMode.disabled = !enabled || app.modesStatus !== 'ready'
      || !current.choices.some(choice => choice.mode === targetMode)
    planMode.onclick = () => {
      if (planMode.disabled || !tools.open) return
      app.updateComposer({ mode: targetMode })
      tools.open = false
      toolsTrigger.focus({ preventScroll: true })
    }
    byId('composer-mode-info').textContent = current.planIssue || (app.modesStatus === 'loading' ? 'Loading collaboration modes…'
      : current.choices.some(mode => mode.mode === 'plan') && !mode.disabled ? ''
        : 'Plan Mode is unavailable for this conversation.')

    byId('composer-tier-field').hidden = !current.tiers.length
    tier.disabled = !enabled
    if (current.tiers.length) {
      options(tier, [
        { label: 'Automatic', value: '' },
        ...(current.tier && !current.tiers.some(tier => tier.id === 'default')
          ? [{ label: 'Standard', value: 'default' }] : []),
        ...current.tiers.map(tier => ({ label: tier.name, value: tier.id })),
      ], current.serviceTier)
      const defaultTier = effective?.serviceTier ?? current.model?.defaultServiceTier
      byId('composer-tier-info').textContent = [
        current.tiers.find(tier => tier.id === current.serviceTier)?.description ?? current.tier?.description, defaultTier ? `Automatic uses the server’s tier (${defaultTier}).` : '',
      ].filter(Boolean).join(' ')
    }
    const displayedModel = current.model?.displayName != null ? current.model : inherited
    modelPicker.render(displayedModel?.displayName ?? effective?.model,
      displayedModel?.displayName != null ? displayedModel.id : effective?.model)
    effortPicker.render(effortValue ?? undefined)
  }

  function renderNew(selection: {
    provider: HTMLSelectElement; providerLabel: string; providerName: string
    model: HTMLSelectElement; effort: HTMLSelectElement; modelLabel: string
    effortLabel: string; modelId?: string
  }) {
    if (dialog.open) dialog.close()
    planLabel.hidden = true
    providerTrigger.hidden = false
    providerPicker.render(selection.providerLabel, undefined, selection.provider, selection.providerName)
    modelPicker.render(selection.modelLabel, selection.modelId, selection.model)
    effortPicker.render(selection.effortLabel, undefined, selection.effort)
  }

  function closePickers() {
    providerPicker.close('composer-view')
    modelPicker.close('composer-view')
    effortPicker.close('composer-view')
  }

  return { render, renderNew, closePickers }
}
