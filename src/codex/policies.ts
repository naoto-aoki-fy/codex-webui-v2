import type { AskForApproval } from '../protocol/generated/v2/AskForApproval.ts'
import type { SandboxMode } from '../protocol/generated/v2/SandboxMode.ts'
import type { SandboxPolicy } from '../protocol/generated/v2/SandboxPolicy.ts'
import { isRecord } from '../rpc/client.ts'

export const approvalPolicies = ['untrusted', 'on-request', 'never'] as const satisfies readonly AskForApproval[]
const sandboxPresets = {
  'read-only': { type: 'readOnly', networkAccess: false },
  'workspace-write': {
    type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
  },
  'danger-full-access': { type: 'dangerFullAccess' },
} satisfies Record<SandboxMode, SandboxPolicy>
export const sandboxModes = Object.keys(sandboxPresets) as SandboxMode[]

export type PolicySelection = { approval?: typeof approvalPolicies[number]; sandbox?: SandboxMode }
export type NewThreadPolicies = { [K in keyof PolicySelection]: PolicySelection[K] | 'server-default' }

export function approvalSelection(value: unknown) { return approvalPolicies.find(option => option === value) }
export function sandboxSelection(value: unknown) { return sandboxModes.find(option => option === value) }

export function readPolicySelection(value: unknown): PolicySelection {
  if (!isRecord(value)) return {}
  const approval = approvalSelection(value.approval)
  const sandbox = sandboxSelection(value.sandbox)
  return { ...(approval && { approval }), ...(sandbox && { sandbox }) }
}

export function resolveNewThreadPolicies(choice: NewThreadPolicies, defaults: PolicySelection) {
  return {
    approvalPolicy: approvalSelection(choice.approval ?? defaults.approval),
    sandbox: sandboxSelection(choice.sandbox ?? defaults.sandbox),
  }
}

export function turnPolicySettings(pending: PolicySelection) {
  return {
    ...(pending.approval && { approvalPolicy: pending.approval }),
    ...(pending.sandbox && { sandboxPolicy: sandboxPresets[pending.sandbox] }),
  }
}

export function sandboxMode(policy: SandboxPolicy | undefined) {
  return sandboxModes.find(mode => sandboxPresets[mode].type === policy?.type)
}

export function matchesSandboxPreset(policy: SandboxPolicy | undefined, mode: SandboxMode) {
  if (sandboxMode(policy) !== mode || !policy) return false
  switch (policy.type) {
    case 'dangerFullAccess': return true
    case 'readOnly': return policy.networkAccess === false
    case 'workspaceWrite': return Array.isArray(policy.writableRoots) && policy.writableRoots.length === 0
      && policy.networkAccess === false && policy.excludeTmpdirEnvVar === false && policy.excludeSlashTmp === false
    case 'externalSandbox': return false
  }
}
