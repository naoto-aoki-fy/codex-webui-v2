import { expect, test } from 'vitest'
import { userInputAnswers, type UserInputRequest } from '../../src/codex/client.ts'

const standard: UserInputRequest['params']['questions'][number] = {
  id: 'environment', header: 'Environment', question: 'Continue?', isOther: false, isSecret: false,
  options: [{ label: 'Yes', description: 'Continue' }],
}

test.each([true, false])('encodes optional details with Other available = %s', isOther => {
  const question = { ...standard, isOther }
  const response = (text?: string) => userInputAnswers([question], new Map([[question.id, { option: 0, text }]]))
  expect(response('  Test environment only \n')).toEqual({
    environment: { answers: ['Yes', 'user_note: Test environment only'] },
  })
  expect(response()).toEqual({ environment: { answers: ['Yes'] } })
  expect(response(' \t ')).toEqual({ environment: { answers: ['Yes'] } })
  expect(userInputAnswers([question], new Map([[question.id, { text: 'A note without a choice' }]]))).toBeUndefined()
})

test('requires text for Other and free-text-only questions', () => {
  const other = { ...standard, id: 'custom', isOther: true }
  const freeText = { ...standard, id: 'free-text', options: null }
  expect(userInputAnswers([other], new Map([[other.id, { option: 1, text: ' ' }]]))).toBeUndefined()
  expect(userInputAnswers([freeText], new Map([[freeText.id, { text: ' ' }]]))).toBeUndefined()
  expect(userInputAnswers([other, freeText], new Map([
    [other.id, { option: 1, text: ' Custom ' }],
    [freeText.id, { text: ' Explanation ' }],
  ]))).toEqual({
    custom: { answers: ['None of the above', 'user_note: Custom'] },
    'free-text': { answers: ['user_note: Explanation'] },
  })
})
