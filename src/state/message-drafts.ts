import { imageCountLimit } from '../codex/image-input.ts'
import type { SkillSelection } from '../codex/client.ts'
import { readPolicySelection, type PolicySelection } from '../codex/policies.ts'
import { isRecord } from '../rpc/client.ts'
import type { Preferences } from '../storage/preferences.ts'
import { readSavedAttachments, type SavedAttachment } from './attachments.ts'

type StashedMessage = {
  operation: string
  body: string
  files: SavedAttachment[]
  skills: SkillSelection[]
  imageCount: number
  failed: boolean
}

type MessageDraft = {
  body: string
  files: unknown[]
  skills: SkillSelection[]
  policies?: PolicySelection
  sent?: StashedMessage
  reviewRequired: boolean
}

export function uniqueSkills(skills: readonly SkillSelection[]) {
  const byPath = new Map<string, SkillSelection>()
  for (const skill of skills) {
    if (!byPath.has(skill.path)) byPath.set(skill.path, skill)
  }
  return [...byPath.values()]
}

function readSkills(value: unknown) {
  if (!Array.isArray(value)) return []
  return uniqueSkills(value.flatMap(item => isRecord(item) && typeof item.name === 'string' && item.name.trim()
    && typeof item.path === 'string' && item.path.trim() ? [{ name: item.name, path: item.path }] : []))
}

function remainingPolicies(pending?: PolicySelection, applied?: PolicySelection) {
  const approval = pending?.approval === applied?.approval ? undefined : pending?.approval
  const sandbox = pending?.sandbox === applied?.sandbox ? undefined : pending?.sandbox
  return approval || sandbox ? { ...(approval && { approval }), ...(sandbox && { sandbox }) } : undefined
}

// The attachment key used to hold only an array of uploaded references. Once a send
// starts, one record commits both the detached message and the new editable draft.
export class MessageDrafts {
  private readonly parsed = new Map<string, { raw: string; draft?: MessageDraft; legacyFiles?: unknown[] }>()
  private readonly bodies = new Map<string, string>()
  private readonly unsettledStorage = new Map<string, { operation: string; failed: boolean; applied?: PolicySelection }>()

  constructor(private readonly preferences: Preferences) {}

  private read(key: string) {
    const raw = this.preferences.readShared(key) ?? this.preferences.get(key)
    const cached = this.parsed.get(key)
    if (cached?.raw === raw) return cached
    const result: NonNullable<typeof cached> = { raw }
    try {
      const value: unknown = raw ? JSON.parse(raw) : undefined
      if (Array.isArray(value)) result.legacyFiles = value
      if (isRecord(value) && typeof value.body === 'string' && Array.isArray(value.files)) {
        const policies = remainingPolicies(readPolicySelection(value.policies))
        result.draft = { body: value.body, files: value.files, skills: readSkills(value.skills),
          ...(policies && { policies }), reviewRequired: value.reviewRequired === true }
        const sent = value.sent
        if (isRecord(sent) && typeof sent.operation === 'string' && typeof sent.body === 'string'
          && Array.isArray(sent.files) && typeof sent.imageCount === 'number'
          && Number.isInteger(sent.imageCount) && sent.imageCount >= 0 && sent.imageCount <= imageCountLimit) {
          result.draft.sent = { operation: sent.operation, body: sent.body, files: readSavedAttachments(sent.files, 4),
            skills: readSkills(sent.skills), imageCount: sent.imageCount, failed: sent.failed === true }
        }
      }
    } catch {
      // Treat malformed legacy or current storage as unavailable.
    }
    this.parsed.set(key, result)
    return result
  }

  get(key: string) {
    const draft = this.read(key).draft
    const settled = this.unsettledStorage.get(key)
    if (!draft?.sent || settled?.operation !== draft.sent.operation) return draft
    return { ...draft, sent: settled.failed ? { ...draft.sent, failed: true } : undefined,
      policies: remainingPolicies(draft.policies, settled.applied), reviewRequired: false }
  }

  body(key: string, legacyKey: string) {
    return this.bodies.get(key) ?? this.get(key)?.body ?? this.preferences.get(legacyKey)
  }

  readFiles(key: string) {
    const { draft, legacyFiles } = this.read(key)
    return draft?.files ?? legacyFiles ?? []
  }

  writeBody(key: string, legacyKey: string, body: string) {
    this.bodies.set(key, body)
    const draft = this.get(key)
    return draft ? this.preferences.set(key, JSON.stringify({ ...draft, body })) : this.preferences.set(legacyKey, body)
  }

  writeFiles(key: string, files: SavedAttachment[]) {
    const draft = this.get(key)
    this.preferences.set(key, draft ? JSON.stringify({ ...draft, files }) : files.length ? JSON.stringify(files) : '')
  }

  writeSkills(key: string, legacyKey: string, skills: SkillSelection[], reviewRequired: boolean) {
    const draft = this.get(key) ?? { files: this.readFiles(key), reviewRequired }
    return this.save(key, { ...draft, body: this.body(key, legacyKey), skills })
  }

  writePolicies(key: string, legacyKey: string, policies: PolicySelection, reviewRequired: boolean) {
    const draft = this.get(key) ?? { files: this.readFiles(key), skills: [], reviewRequired }
    return this.save(key, { ...draft, body: this.body(key, legacyKey), policies })
  }

  start(key: string, body: string, files: SavedAttachment[], imageCount: number, skills: SkillSelection[] = []) {
    const operation = String(crypto.getRandomValues(new Uint32Array(4)))
    const sent = { operation, body, files, skills, imageCount, failed: false }
    if (!this.save(key, { body: '', files: [], skills: [], policies: this.get(key)?.policies, sent, reviewRequired: true })) return
    this.bodies.set(key, '')
    return operation
  }

  save(key: string, draft: MessageDraft, updateBody = false) {
    if (!this.preferences.setPersistent(key, JSON.stringify(draft))) return false
    if (updateBody) this.bodies.set(key, draft.body)
    this.unsettledStorage.delete(key)
    return true
  }

  acknowledge(key: string, operation: string, failed: boolean, applied: PolicySelection = {}) {
    const draft = this.get(key)
    if (draft?.sent?.operation !== operation) return true
    const sent = failed ? { ...draft.sent, failed } : undefined
    const policies = remainingPolicies(draft.policies, failed ? undefined : applied)
    if (this.save(key, { ...draft, sent, policies, reviewRequired: false })) return true
    this.unsettledStorage.set(key, { operation, failed, applied: failed ? undefined : applied })
    return false
  }
}
