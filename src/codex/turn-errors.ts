import { isRecord } from '../rpc/client.ts'

const generic = 'App Server reported an execution error.'

export function turnErrorMessage(info: unknown, beforeStart = false) {
  switch (info) {
    case 'unauthorized': return 'Provider authentication failed.'
    case 'usageLimitExceeded': return 'The provider usage limit was reached.'
    case 'rateLimitExceeded': return 'The provider rate limit was reached.'
    case 'sessionBudgetExceeded': return 'The session budget was reached.'
  }
  if (isRecord(info) && Object.keys(info).length === 1) {
    for (const type of [
      'httpConnectionFailed', 'responseStreamConnectionFailed',
      'responseStreamDisconnected', 'responseTooManyFailedAttempts',
    ]) {
      if (!Object.hasOwn(info, type) || !isRecord(info[type])) continue
      switch (info[type].httpStatusCode) {
        case 401: return 'Provider authentication failed.'
        case 403: return 'Provider permissions are insufficient.'
        case 429: return 'The provider rate limit was reached.'
        default: return 'App Server reported a provider communication error.'
      }
    }
  }
  return beforeStart ? 'App Server reported an execution error before the turn began.' : generic
}
