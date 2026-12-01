import type { InitializeParams } from '../protocol/generated/InitializeParams.ts'

export const initializeParams = {
  clientInfo: { name: 'codex_webui', title: 'Codex WebUI', version: '0.1.0' },
  capabilities: { experimentalApi: true, requestAttestation: false },
} satisfies InitializeParams
