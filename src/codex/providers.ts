import type { CodexClient } from './client.ts'
import type { ModelProviderError } from '../protocol/generated/v2/ModelProviderError.ts'
import { isRecord, RpcRemoteError } from '../rpc/client.ts'

export type ProviderList = Awaited<ReturnType<CodexClient['listProviders']>>
export type ProviderError = ModelProviderError['type']

export function providerOrigin(value: unknown) {
  if (typeof value !== 'string' || /[\s\x00-\x1f\x7f\\]|%(?![0-9a-f]{2})/iu.test(value)) return
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || authority.includes('@')) return
  try {
    const url = new URL(value)
    if (!url.username && !url.password) return url.origin
  } catch { /* Malformed endpoints have no display origin. */ }
}

export function gatewayAuthMode(mode: unknown) {
  switch (mode) {
    case 'none':
    case 'environmentVariable':
    case 'externallyConfigured': return mode
  }
}

export function providerAuthentication(mode: ReturnType<typeof gatewayAuthMode>) {
  switch (mode) {
    case 'none': return 'No authentication required'
    case 'environmentVariable': return 'Environment variable authentication · Status unknown'
    case 'externallyConfigured': return 'Externally configured authentication · Status unknown'
    default: return 'Authentication method not reported · Status unknown'
  }
}

export function providerError(error: unknown): ProviderError | undefined {
  if (!(error instanceof RpcRemoteError) || !isRecord(error.data)
    || typeof error.data.modelProvider !== 'string' || !error.data.modelProvider) return
  const { type, requiredModelProvider, currentModelProvider } = error.data
  if (type === 'modelProviderNotConfigured'
    || (type === 'modelProviderPolicyConflict' && typeof requiredModelProvider === 'string')
    || (type === 'modelProviderMismatch' && typeof currentModelProvider === 'string')) return type
}

export function providerErrorMessage(error: ProviderError) {
  switch (error) {
    case 'modelProviderNotConfigured':
      return 'Execution is unavailable because App Server no longer has this provider configured. Restore it on App Server, then refresh providers.'
    case 'modelProviderPolicyConflict':
      return 'Execution is blocked by managed provider requirements. Contact your administrator, then refresh providers.'
    case 'modelProviderMismatch':
      return 'App Server rejected a provider mismatch. Refresh providers and retry the conversation.'
  }
}

export function providerLabel(list: ProviderList | undefined, id: string) {
  const provider = list?.data.find(provider => provider.id === id)
  return provider?.name && provider.name !== id ? `${provider.name} (${id})` : id
}

export function defaultWriteError(error: unknown) {
  if (error instanceof RpcRemoteError && isRecord(error.data)) {
    switch (error.data.config_write_error_code) {
      case 'configLayerReadonly': return 'The App Server user configuration is read-only.'
      case 'configRequirementReadonly': return 'Managed requirements control the App Server default provider.'
      case 'configValidationError': return 'App Server rejected this provider in the effective configuration.'
      case 'configVersionConflict': return 'The App Server configuration changed during the operation.'
    }
  }
  return 'The default provider change could not be confirmed.'
}
