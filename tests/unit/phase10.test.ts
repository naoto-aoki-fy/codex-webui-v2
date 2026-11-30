import { expect, test } from 'vitest'
import { gatewayAuthMode, providerAuthentication, providerOrigin } from '../../src/codex/providers.ts'
import { turnErrorMessage } from '../../src/codex/turn-errors.ts'
import { accountStatus } from '../../src/ui/connection-details.ts'

test.each([
  ['HTTPS://Example.Test:8443/private?q=secret#fragment', 'https://example.test:8443'],
  ['http://[::1]:9080/v1', 'http://[::1]:9080'],
  ['https://user:password@example.test/path', undefined],
  ['https://user@example.test', undefined],
  ['https://@example.test', undefined],
  ['https:///', undefined],
  ['https://example.test:bad/', undefined],
  ['https://example.test/%broken', undefined],
  ['https://exa mple.test/', undefined],
  ['https://exa\nmple.test/', undefined],
  ['/relative', undefined],
  ['file:///secret', undefined],
  ['javascript:alert(1)', undefined],
  [null, undefined],
  [undefined, undefined],
  [{}, undefined],
])('projects endpoint %j to a display origin', (url, origin) => {
  expect(providerOrigin(url)).toBe(origin)
})

test.each([
  ['none', 'No authentication required'],
  ['environmentVariable', 'Environment variable authentication · Status unknown'],
  ['externallyConfigured', 'Externally configured authentication · Status unknown'],
  ['futureMode', 'Authentication method not reported · Status unknown'],
  [undefined, 'Authentication method not reported · Status unknown'],
])('reports authentication evidence for gateway mode %j', (mode, label) => {
  expect(providerAuthentication(gatewayAuthMode(mode))).toBe(label)
})

test('derives login status from the connection account response', () => {
  expect(accountStatus(undefined)).toEqual([])
  expect(accountStatus({ account: null, requiresOpenaiAuth: true })[0]).toBe('Unauthenticated')
  expect(accountStatus({ account: null, requiresOpenaiAuth: false })[0]).toBe('No account reported.')
  expect(accountStatus({ account: { type: 'apiKey' }, requiresOpenaiAuth: false })[0]).toBe('Authenticated')
})

test.each([
  ['unauthorized', 'Provider authentication failed.'],
  [{ httpConnectionFailed: { httpStatusCode: 401 } }, 'Provider authentication failed.'],
  [{ responseStreamConnectionFailed: { httpStatusCode: 403 } }, 'Provider permissions are insufficient.'],
  [{ responseTooManyFailedAttempts: { httpStatusCode: 429 } }, 'The provider rate limit was reached.'],
  ['rateLimitExceeded', 'The provider rate limit was reached.'],
  ['usageLimitExceeded', 'The provider usage limit was reached.'],
  ['sessionBudgetExceeded', 'The session budget was reached.'],
  [{ responseTooManyFailedAttempts: { httpStatusCode: 502 } }, 'App Server reported a provider communication error.'],
  [{ responseStreamDisconnected: { httpStatusCode: null } }, 'App Server reported a provider communication error.'],
  [{ httpConnectionFailed: { httpStatusCode: '401' } }, 'App Server reported a provider communication error.'],
  [{ futureVariant: { httpStatusCode: 401 } }, 'App Server reported an execution error.'],
  ['token expired: body secret', 'App Server reported an execution error.'],
  [null, 'App Server reported an execution error.'],
])('classifies structured turn error %j', (info, message) => {
  expect(turnErrorMessage(info)).toBe(message)
})
