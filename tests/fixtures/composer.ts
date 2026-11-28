import type { Model } from '../../src/protocol/generated/v2/Model.ts'
import type { CollaborationModeMask } from '../../src/protocol/generated/v2/CollaborationModeMask.ts'

export const model = (id: string, capabilities: Partial<Model> = {}): Model => ({
  id, model: `wire-${id}`, displayName: id, description: `Description of ${id}`, isDefault: false,
  hidden: false, upgrade: null, upgradeInfo: null, availabilityNux: null, modelSpecialty: null,
  supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced effort' }],
  defaultReasoningEffort: 'medium', inputModalities: ['text'], supportsPersonality: false, multiAgentVersion: null,
  additionalSpeedTiers: [], serviceTiers: [], defaultServiceTier: null, availableAccessPrograms: null,
  ...capabilities,
})

export const fastModel = model('Quick fixture', {
  isDefault: true,
  supportedReasoningEfforts: [
    { reasoningEffort: 'medium', description: 'Balanced effort' },
    { reasoningEffort: 'none', description: 'No extra reasoning' },
  ],
  serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Fixture Fast tier' }],
})
export const otherModel = model('Detailed fixture', {
  supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'More reasoning' }],
  defaultReasoningEffort: 'high',
  additionalSpeedTiers: ['priority'],
})
export const modes: CollaborationModeMask[] = [
  { name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'medium' },
  { name: 'Default', mode: 'default', model: null, reasoning_effort: null },
]
