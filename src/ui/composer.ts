import type { ModeKind } from '../protocol/generated/ModeKind.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'

type Choice = { label: string; value: string }

function options(select: HTMLSelectElement, choices: Choice[], selected = '') {
  // Keep controls and their options stable during unrelated thread and turn updates.
  if (select.options.length !== choices.length || choices.some((choice, index) =>
    select.options[index]?.value !== choice.value || select.options[index]?.text !== choice.label)) {
    select.replaceChildren(...choices.map(({ label, value }) => new Option(label, value)))
  }
  if (select.value !== selected) select.value = selected
}

export function mountComposerSettings(app: AppState) {
  const trigger = byId<HTMLButtonElement>('composer-settings')
  const dialog = byId<HTMLDialogElement>('composer-dialog')
  const model = byId<HTMLSelectElement>('composer-model')
  const effort = byId<HTMLSelectElement>('composer-effort')
  const mode = byId<HTMLSelectElement>('composer-mode')
  const tier = byId<HTMLSelectElement>('composer-tier')
  const retry = byId<HTMLButtonElement>('retry-models')

  trigger.onclick = () => { render(); dialog.showModal() }
  retry.onclick = () => { void app.retryModels() }
  model.onchange = () => app.updateComposer({ modelId: model.value || undefined })
  mode.onchange = () => app.updateComposer({ mode: (mode.value || undefined) as ModeKind | undefined })
  tier.onchange = () => app.updateComposer({ serviceTier: tier.value === 'priority' || tier.value === 'default'
    ? tier.value : undefined })

  function render() {
    const active = app.active
    const enabled = !!active?.ready && app.connection === 'connected'
    trigger.disabled = !enabled
    if (!enabled && dialog.open) dialog.close()
    const current = app.composerSettings
    const { models = [], status } = app.catalog ?? {}
    const effective = active?.execution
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
    byId('composer-model-info').textContent = status === 'loading' ? 'Loading model catalog…'
      : status === 'error' ? 'Model catalog unavailable. You can send using the thread’s settings.'
        : !status ? 'Model catalog unavailable.'
          : !models.length ? 'App Server advertised no selectable models.'
            : modelText || (serverDefault ? `Server default is ${serverDefault.displayName}.` : '')
    model.disabled = !enabled || !models.length || !!current.preset?.model
    retry.hidden = status !== 'error'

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
    effort.disabled = !enabled
    const effortValue = current.settings.collaborationMode?.settings.reasoning_effort
      ?? current.settings.effort ?? effective?.effort
    byId('composer-effort-info').textContent =
      current.efforts.find(option => option.reasoningEffort === effortValue)?.description ?? ''

    const modeLabel = current.choices.find(preset => preset.mode === effective?.mode)?.name ?? effective?.mode
    options(mode, [
      { label: modeLabel ? `Automatic (${modeLabel})` : 'Automatic', value: '' },
      ...current.choices.map(choice => ({ label: choice.name, value: choice.mode! })),
    ], current.preset?.mode ?? '')
    mode.disabled = !enabled || !current.choices.length || !(current.model?.model ?? effective?.model)
    byId('composer-mode-info').textContent = app.modesStatus === 'loading' ? 'Loading collaboration modes…'
      : current.choices.some(mode => mode.mode === 'plan') && !mode.disabled ? ''
        : 'Plan Mode is unavailable for this conversation.'

    byId('composer-tier-field').hidden = !current.tier
    tier.disabled = !enabled
    if (current.tier) {
      options(tier, [
        { label: 'Automatic', value: '' },
        { label: 'Standard', value: 'default' },
        { label: current.tier.name, value: current.tier.id },
      ], current.serviceTier)
      const defaultTier = effective?.serviceTier ?? current.model?.defaultServiceTier
      byId('composer-tier-info').textContent = [
        current.tier.description, defaultTier ? `Automatic uses the server’s tier (${defaultTier}).` : '',
      ].filter(Boolean).join(' ')
    }
    const label = [current.model?.displayName, current.preset?.name, current.serviceTier === 'priority' ? current.tier?.name : '']
      .filter(Boolean).join(' · ')
    const caption = label ? `Settings · ${label}` : 'Execution settings'
    byId('composer-settings-caption').textContent = caption
    trigger.title = caption
  }

  return render
}
