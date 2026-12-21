import type { TurnSettings } from '../codex/client.ts'
import type { ModeKind } from '../protocol/generated/ModeKind.ts'
import type { CollaborationModeMask } from '../protocol/generated/v2/CollaborationModeMask.ts'
import type { Model } from '../protocol/generated/v2/Model.ts'
import { isRecord } from '../rpc/client.ts'

// The pinned protocol uses priority for Fast and default for explicit standard speed.
const fastTierId = 'priority'

export type ComposerPreferences = {
  modelProvider?: string
  modelId?: string
  effort?: string | null
  mode?: ModeKind
  serviceTier?: string
}

export type EffectiveSettings = {
  model?: string
  modelProvider?: string
  effort?: string | null
  mode?: ModeKind
  serviceTier?: string | null
}

export function readComposerPreferences(raw: string): ComposerPreferences {
  if (!raw) return {}
  let value: unknown
  try { value = JSON.parse(raw) } catch { return {} }
  if (!isRecord(value)) return {}
  return {
    modelProvider: typeof value.modelProvider === 'string' ? value.modelProvider || undefined : undefined,
    modelId: typeof value.modelId === 'string' ? value.modelId || undefined : undefined,
    effort: value.effort === null || typeof value.effort === 'string' ? value.effort : undefined,
    mode: value.mode === 'plan' || value.mode === 'default' ? value.mode : undefined,
    serviceTier: typeof value.serviceTier === 'string' && (typeof value.modelProvider === 'string'
      || value.serviceTier === fastTierId || value.serviceTier === 'default') ? value.serviceTier : undefined,
  }
}

export function resolveComposer(
  saved: ComposerPreferences,
  effective: EffectiveSettings,
  models: Model[],
  modes: CollaborationModeMask[],
  fastEnabled: boolean,
) {
  const preferredModel = models.find(model => model.id === saved.modelId)
  const inheritedModel = models.find(model => model.model === effective.model)
  const model = preferredModel ?? inheritedModel
  const efforts = model?.supportedReasoningEfforts ?? []
  const supportsEffort = (value: string | null | undefined): value is string =>
    efforts.some(option => option.reasoningEffort === value)
  const defaultEffort = model?.defaultReasoningEffort || undefined
  const effortPreference = !saved.modelId || preferredModel ? saved.effort : undefined
  const effort = effortPreference === null && defaultEffort ? null
    : supportsEffort(effortPreference) ? effortPreference : undefined
  const changesModel = !!model && model.model !== effective.model
  const effortOverride = effort ?? (effort === null || changesModel || (effortPreference !== undefined && model)
    ? defaultEffort : undefined)
  const resolvedEffort = effortOverride ?? (changesModel ? undefined : effective.effort)
  const advertisedFastTier = model?.serviceTiers?.find(tier => tier.id === fastTierId)
  const tiers = (model?.serviceTiers ?? []).filter(tier => tier.id !== fastTierId || fastEnabled)
  const tier = tiers.find(tier => tier.id === fastTierId)
  const validTier = tiers.some(tier => tier.id === saved.serviceTier) || (tier && saved.serviceTier === 'default')
  const serviceTier = validTier && (!saved.modelId || preferredModel) ? saved.serviceTier : undefined

  const choices = model?.model ? modes.filter(mode => (mode.mode === 'plan' || mode.mode === 'default')
    && (!mode.model || models.some(model => model.model === mode.model))) : []
  const preset = choices.find(mode => mode.mode === saved.mode)
  const settings: TurnSettings = {}
  if (serviceTier) settings.serviceTierForTurn = serviceTier
  if (preset?.mode && model) {
    settings.collaborationMode = {
      mode: preset.mode,
      settings: { model: model.model, reasoning_effort: resolvedEffort ?? null, developer_instructions: null },
    }
  } else {
    if (preferredModel) settings.model = preferredModel.model
    if (effortOverride) settings.effort = effortOverride
  }
  return {
    preferredModel, model, efforts, defaultEffort, effort, resolvedEffort, choices, preset,
    advertisedFastTier, tiers, tier, serviceTier, settings,
  }
}
