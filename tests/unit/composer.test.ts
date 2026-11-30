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

test('builds native mode settings from advertised presets and compatible model choices', () => {
  expect(resolve({ mode: 'plan' }).settings).toEqual({
    collaborationMode: {
      mode: 'plan', settings: { model: fastModel.model, reasoning_effort: 'medium', developer_instructions: null },
    },
  })
  expect(resolve({ mode: 'default', modelId: otherModel.id, effort: 'high' }).settings).toEqual({
    collaborationMode: {
      mode: 'default', settings: { model: otherModel.model, reasoning_effort: 'high', developer_instructions: null },
    },
  })
  expect(resolveComposer({ mode: 'plan' }, effective, [fastModel], [], true).settings).toEqual({})
  expect(resolveComposer({ mode: 'plan' }, {}, [fastModel], modes, true).settings).toEqual({})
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
