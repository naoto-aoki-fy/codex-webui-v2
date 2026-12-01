import { providerAuthentication, providerErrorMessage } from '../codex/providers.ts'
import type { AppState } from '../state/app.ts'
import type { NewThreadDraft } from '../state/new-thread.ts'
import { byId, options } from './elements.ts'

function message(id: string, text: string) {
  const node = byId(id)
  if (node.textContent !== text) node.textContent = text
  node.hidden = !text
}

export function mountProviderControls(app: AppState, newDraft: () => NewThreadDraft | undefined, updateControls: () => void) {
  const provider = byId<HTMLSelectElement>('new-thread-provider')
  const model = byId<HTMLSelectElement>('new-thread-model')
  const effort = byId<HTMLSelectElement>('new-thread-effort')
  const retryModels = byId<HTMLButtonElement>('new-thread-retry-models')
  const refreshNew = byId<HTMLButtonElement>('new-thread-refresh-providers')
  const refresh = byId<HTMLButtonElement>('refresh-providers')
  const serverChoice = byId<HTMLSelectElement>('server-provider-choice')
  const review = byId<HTMLButtonElement>('change-default-provider')
  const confirmation = byId<HTMLDialogElement>('default-provider-dialog')
  const apply = byId<HTMLButtonElement>('apply-default-provider')
  let intent: { id: string; list: NonNullable<typeof app.providers.list> } | undefined
  let serverListSignature = ''
  const selection = () => {
    const provider = newDraft()?.provider
    return provider === undefined ? app.preferredProvider : provider || undefined
  }
  const choice = () => {
    const provider = selection()
    return { provider, ...newDraft()?.modelChoice(app.newThreadProviderId(provider), app.newThreadPreferences(provider)) }
  }

  const refreshProviders = () => { void app.refreshProviders() }
  refresh.onclick = refreshNew.onclick = refreshProviders
  retryModels.onclick = () => { void app.loadNewThreadCatalog(selection(), true) }

  provider.onchange = () => {
    const draft = newDraft()
    if (app.creating || !draft) return
    draft.provider = provider.value
    updateControls()
  }
  model.onchange = () => {
    const draft = newDraft()
    if (!draft || app.creating) return
    const { provider, effort } = choice()
    const modelId = model.value || undefined
    const selected = app.newThreadCatalog(provider)?.models.find(model => model.id === modelId)
    const valid = selected?.supportedReasoningEfforts?.some(option => option.reasoningEffort === effort)
    draft.setModelChoice(app.newThreadProviderId(provider), { modelId, effort: valid ? effort : undefined })
    updateControls()
  }
  effort.onchange = () => {
    const draft = newDraft()
    if (!draft || app.creating) return
    const { provider, modelId } = choice()
    draft.setModelChoice(app.newThreadProviderId(provider), { modelId, effort: effort.value || undefined })
    updateControls()
  }

  function validNew() {
    const { provider, modelId, effort } = choice()
    return !app.newThreadChoiceError(provider, modelId, effort)
  }

  function renderNew() {
    const { status, list } = app.providers
    const { provider: selection, modelId, effort: reasoning } = choice()
    const effective = app.newThreadProviderId(selection)
    const listed = list?.data ?? []
    const defaultId = list?.defaultProviderId
    const pickerName = (id: string) => id === 'openai' ? 'OpenAI' : app.providerLabel(id)
    const reportedName = listed.find(({ id }) => id === defaultId)?.name.trim()
    const defaultName = status === 'ready' && defaultId && (defaultId === 'openai' || reportedName)
      ? pickerName(defaultId) : undefined
    const defaultLabel = defaultName ? `${defaultName} (default)` : 'Server default'
    const choices = [
      { value: '', label: defaultLabel },
      ...listed.map(({ id }) => ({ value: id, label: pickerName(id) })),
    ]
    const missing = selection && !listed.some(({ id }) => id === selection)
    if (missing) choices.push({ value: selection!, label: `${selection} (unavailable)` })
    options(provider, choices, selection)
    provider.disabled = app.creating
    message('new-thread-provider-status', status === 'loading' ? 'Loading providers…'
      : status !== 'ready' ? 'Provider discovery is unavailable. App Server can still resolve its default.'
        : missing ? 'The selected provider is unavailable. Refresh providers or choose a different provider.'
          : !listed.length ? 'No explicit provider choices were returned.' : '')
    refreshNew.hidden = status === 'ready' && !missing
    refreshNew.disabled = status === 'loading' || app.creating || app.changingDefaultProvider
    const catalog = app.newThreadCatalog(selection)
    if (!catalog && effective && status === 'ready') {
      const draft = newDraft()
      queueMicrotask(() => {
        if (draft === newDraft() && choice().provider === selection) void app.loadNewThreadCatalog(selection)
      })
    }
    const models = catalog?.models ?? []
    const selected = models.find(candidate => candidate.id === modelId)
    const invalidModel = !!modelId && catalog?.status === 'ready' && !selected
    options(model, [
      { value: '', label: 'Automatic' },
      ...models.map(model => ({
        value: model.id, label: model.isDefault ? `${model.displayName} (catalog default)` : model.displayName,
      })),
      ...(modelId && !selected ? [{ value: modelId, label: invalidModel ? 'Selected model unavailable' : 'Selected model' }] : []),
    ], modelId)
    model.disabled = app.creating || (!models.length && !modelId)
    const efforts = selected?.supportedReasoningEfforts ?? []
    const invalidEffort = !!reasoning && !!selected && !efforts.some(option => option.reasoningEffort === reasoning)
    message('new-thread-model-status', catalog?.providerError ? providerErrorMessage(catalog.providerError)
      : catalog?.status === 'error' ? 'Model catalog unavailable. Check provider access on the App Server or retry.'
        : catalog?.status === 'loading' || (!catalog && effective && status === 'ready' && !missing) ? 'Loading model catalog…'
          : invalidModel ? 'Choose an available model or use Automatic.'
            : invalidEffort ? 'Choose an available reasoning effort or use Automatic.'
              : catalog && !models.length ? 'App Server listed no selectable models.'
                : '')
    retryModels.hidden = catalog?.status !== 'error'
    retryModels.disabled = app.creating
    effort.disabled = app.creating || (!efforts.length && !invalidEffort)
    options(effort, [
      { value: '', label: 'Automatic' },
      ...efforts.map(({ reasoningEffort }) => ({
        value: reasoningEffort,
        label: reasoningEffort !== 'none' && reasoningEffort === selected?.defaultReasoningEffort
          ? `${reasoningEffort} (default)` : reasoningEffort,
      })),
      ...(invalidEffort ? [{ value: reasoning!, label: 'Selected effort unavailable' }] : []),
    ], reasoning ?? undefined)
    return {
      provider, providerLabel: provider.selectedOptions[0]!.label,
      providerName: selection ? pickerName(selection) : defaultName ?? 'Server default',
      model, effort, modelLabel: selected?.displayName ?? (modelId ? model.selectedOptions[0]?.label : 'Automatic'),
      effortLabel: reasoning ?? 'Automatic', modelId,
    }
  }

  review.onclick = () => {
    const { list } = app.providers
    if (!list || review.disabled) return
    intent = { id: serverChoice.value, list }
    message('default-provider-current', app.providerLabel(list.defaultProviderId))
    message('default-provider-after', app.providerLabel(intent.id))
    renderServer()
    confirmation.showModal()
  }
  confirmation.querySelector('form')!.onsubmit = event => {
    event.preventDefault()
    const confirmed = event.submitter === apply && !apply.disabled ? intent : undefined
    intent = undefined
    confirmation.close()
    if (confirmed) void app.setDefaultProvider(confirmed.id, confirmed.list)
  }
  confirmation.onclose = () => { if (!confirmation.open) intent = undefined }
  serverChoice.onchange = renderServer

  function renderServer() {
    const { status, list } = app.providers
    const defaultId = list?.defaultProviderId
    const data = list?.data ?? []
    const label = defaultId && app.providerLabel(defaultId)
    message('server-provider-status', [
      label ? `Effective default · ${label}` : '',
      status === 'loading' ? 'Loading providers…'
        : status === 'error' ? 'Provider discovery failed. Refresh to retry.'
          : status === 'unavailable' ? 'Provider discovery is unavailable on this connection.'
            : !data.length ? 'No explicit providers were returned.'
              : !data.some(({ id }) => id === defaultId) ? 'The effective default has no explicit list entry.' : '',
      status === 'ready' && data.length && !list?.canChangeDefault
        ? 'The App Server default is controlled by server configuration.' : '',
    ].filter(Boolean).join(' '))
    const entries = data.map(({ id, type, canEdit, auth, origin }) => [
      app.providerLabel(id), type, canEdit ? 'Editable in App Server user configuration' : 'Read-only in App Server user configuration',
      origin, 'Communication specifications not reported',
      providerAuthentication(auth), id === defaultId ? 'default' : '',
    ].filter(Boolean).join(' · '))
    const signature = JSON.stringify(entries)
    if (serverListSignature !== signature) {
      serverListSignature = signature
      byId('server-provider-list').replaceChildren(...entries.map(text => {
        const item = document.createElement('li')
        item.textContent = text
        return item
      }))
    }
    byId('server-provider-list').hidden = !entries.length
    refresh.disabled = app.connection !== 'connected' || status === 'loading' || app.changingDefaultProvider
    const alternatives = data.filter(entry => entry.id !== defaultId)
    const previous = serverChoice.value
    options(serverChoice, [{ value: '', label: 'Choose a provider' },
      ...alternatives.map(({ id }) => ({ value: id, label: app.providerLabel(id) }))],
    alternatives.some(({ id }) => id === previous) ? previous : '')
    serverChoice.hidden = review.hidden = !app.canSetDefaultProvider || !alternatives.length
    serverChoice.labels?.forEach(label => { label.hidden = serverChoice.hidden })
    review.disabled = serverChoice.hidden || !serverChoice.value
    apply.disabled = !intent || !app.canSetDefaultProvider || intent.list !== list
    message('server-provider-feedback', app.defaultProviderFeedback)
  }

  return {
    renderNew, renderServer, validNew, choice,
  }
}
