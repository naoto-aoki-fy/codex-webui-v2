import type { ThreadStartResponse } from '../protocol/generated/v2/ThreadStartResponse.ts'
import type { ThreadSettings } from '../protocol/generated/v2/ThreadSettings.ts'

export function runConfiguration(settings: Pick<ThreadStartResponse, 'approvalPolicy' | 'activePermissionProfile'>
  & { sandbox?: ThreadStartResponse['sandbox']; sandboxPolicy?: ThreadSettings['sandboxPolicy'] }) {
  const sandbox = settings.sandboxPolicy ?? settings.sandbox
  return {
    sandbox: sandbox?.type,
    approvalPolicy: typeof settings.approvalPolicy === 'object' && settings.approvalPolicy
      ? 'granular' : settings.approvalPolicy,
    profile: settings.activePermissionProfile === null ? null : settings.activePermissionProfile?.id,
  }
}
