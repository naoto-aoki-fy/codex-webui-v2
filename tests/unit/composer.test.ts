import { expect, test } from 'vitest'
import { resolveComposer, readComposerPreferences } from '../../src/state/composer.ts'
import { fastModel, modes, otherModel } from '../fixtures/composer.ts'

const effective = { model: fastModel.model, effort: 'medium', mode: 'default' } as const
const resolve = (saved: Parameters<typeof resolveComposer>[0], fastEnabled = true) =>
  resolveComposer(saved, effective, [fastModel, otherModel], modes, fastEnabled)

test('uses the native slug and a compatible default when changing model', () => {
  const settings = resolve({ modelId: otherModel.id, effort: 'none', serviceTier: 'priority' })
  expect(settings.efforts.map(option => option.reasoningEffort)).toEqual(['high'])
  expect(settings.tier).toBeUndefined()
  expect(settings.settings).toEqual({ model: otherModel.model, effort: 'high' })
})

test('distinguishes inherited execution, the advertised effort default and explicit none', () => {
  expect(resolve({}).settings).toEqual({})
  expect(resolve({ effort: null }).settings).toEqual({ effort: 'medium' })
  expect(resolve({ effort: 'none' }).settings).toEqual({ effort: 'none' })
  expect(resolve({ effort: 'outdated' }).settings).toEqual({ effort: 'medium' })
  expect(resolve({ modelId: 'outdated', effort: 'none', serviceTier: 'priority' }).settings).toEqual({})
  expect(resolveComposer({}, {}, [fastModel], modes, true).settings).toEqual({})
})

test('requires the native Fast tier and enabled thread feature and preserves explicit standard speed', () => {
  expect(resolve({ serviceTier: 'priority' }).settings).toEqual({ serviceTierForTurn: 'priority' })
  expect(resolve({ serviceTier: 'default' }).settings).toEqual({ serviceTierForTurn: 'default' })
  expect(resolve({ serviceTier: 'priority' }, false).settings).toEqual({})
  expect(resolve({ modelId: otherModel.id, serviceTier: 'priority' }).settings).not.toHaveProperty('serviceTierForTurn')
})

test.each([
  { choice: 'explicit', modelId: otherModel.id, effort: 'high', model: otherModel, reasoning: 'high', inherited: 'medium' },
  { choice: 'Automatic', modelId: undefined, effort: undefined, model: fastModel, reasoning: 'none', inherited: 'none' },
  { choice: 'Model default', modelId: fastModel.id, effort: null, model: fastModel, reasoning: 'medium', inherited: 'none' },
  { choice: 'explicit none', modelId: fastModel.id, effort: 'none', model: fastModel, reasoning: 'none', inherited: 'medium' },
])('preserves $choice model and effort when switching between Plan and Default', ({
  modelId, effort, model, reasoning, inherited,
}) => {
  const execution = { ...effective, effort: inherited }
  const advertised = [
    { name: 'Plan preset', mode: 'plan', model: otherModel.model, reasoning_effort: 'high' },
    { name: 'Default preset', mode: 'default', model: fastModel.model, reasoning_effort: 'medium' },
  ] as const
  for (const preset of advertised) {
    const result = resolveComposer({ mode: preset.mode, modelId, effort }, execution,
      [fastModel, otherModel], [...advertised], true)
    expect(result.preset?.name).toBe(preset.name)
    expect(result.model).toBe(model)
    expect(result.effort).toBe(effort)
    expect(result.resolvedEffort).toBe(reasoning)
    expect(result.settings).toEqual({
      collaborationMode: {
        mode: preset.mode, settings: { model: model.model, reasoning_effort: reasoning, developer_instructions: null },
      },
    })
  }
})

test('uses the new model default for incompatible effort and only offers usable modes', () => {
  expect(resolve({ mode: 'plan', modelId: otherModel.id, effort: 'none' }).settings).toEqual({
    collaborationMode: {
      mode: 'plan', settings: { model: otherModel.model, reasoning_effort: 'high', developer_instructions: null },
    },
  })
  const fixedModes = modes.map(mode => ({ ...mode, model: otherModel.model }))
  expect(resolveComposer({ mode: 'plan' }, effective, [fastModel], fixedModes, true).choices).toEqual([])
  expect(resolveComposer({ mode: 'plan' }, {}, [otherModel], fixedModes, true).choices).toEqual([])
  expect(resolveComposer({ mode: 'plan' }, effective, [fastModel], [], true).settings).toEqual({})
})

test('handles malformed or outdated storage and preserves absent fields and explicit defaults', () => {
  expect(readComposerPreferences('{')).toEqual({})
  expect(readComposerPreferences('[]')).toEqual({})
  expect(readComposerPreferences('{"modelId":["bad"],"mode":"missing","serviceTier":"unknown"}')).toEqual({})
  expect(readComposerPreferences('{"effort":null,"serviceTier":"default"}')).toEqual({ effort: null, serviceTier: 'default' })
})

test('uses only the current provider model reasoning and advertised service tiers', () => {
  const economy = { id: 'flex', name: 'Economy', description: 'Fixture tier' }
  const scopedModel = {
    ...fastModel, defaultReasoningEffort: 'none',
    supportedReasoningEfforts: [{ reasoningEffort: 'none', description: 'No reasoning' }],
    serviceTiers: [economy],
  }
  const saved = { modelId: fastModel.id, effort: 'none', serviceTier: 'flex' }
  const scoped = resolveComposer(saved, effective, [scopedModel], [], false)
  expect(scoped.tiers).toEqual([economy])
  expect(scoped.settings).toMatchObject({ model: fastModel.model, effort: 'none', serviceTierForTurn: 'flex' })
  const another = resolveComposer(saved, effective, [{ ...fastModel, supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }] }], [], true)
  expect(another.settings.effort).not.toBe('none')
  expect(another.settings).not.toHaveProperty('serviceTierForTurn')
})
