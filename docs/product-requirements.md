# Protected product requirements

These requirements carry forward the [original Codex WebUI guarantees](https://github.com/naoto-aoki-fy/codex-webui/blob/7f43ec1b7a5382da24b92f94db00742fd8b0b994/docs/product-requirements.md). CAP-001 is deferred, CAP-002 is planned for Phase 8B, and CAP-003 has a Phase 8A implementation with partial acceptance. Maintenance, architecture changes and upstream API migrations must preserve their user-visible behavior and persistence guarantees. Reducing a protected capability requires an explicit product decision.

## CAP-001 · Fork and Revert

From an eligible historical user message, create a separate branch with history strictly before that message. Preserve the original conversation. Restore the selected prompt as an editable, ordinary draft in the destination. The branch and draft survive navigation and reload. Generation starts only after explicit submission.

Distinguish this action in the UI from in-place Revert, which truncates the existing conversation. Forking from an assistant response keeps history through that response, inclusive. Conversation revert operations do not restore workspace file bytes. Portable Fork and Revert uses the same exclusive cutoff and persistent draft with explicit destination provider selection and CAP-002's text transfer. Preserve the native operations alongside it.

Acceptance requires checking exact cutoff, original preservation, persistent draft, and zero automatic submissions. Investigate native fork and rollback cutoff behavior and destination discoverability for the supported version.

## CAP-002 · Portable Fork

Let users explicitly choose another provider and transfer either the complete eligible transcript or history through a selected assistant response, inclusive. Include older unloaded history and preserve roles, ordering, and readable text. Persist the imported history and use it as context for explicit continuation. Preserve the source and its existing draft. Cancellation produces no unintended destination or generation. Prevent duplicate imports and automatic replay after ambiguous outcomes.

Transfer covers readable user and assistant text. Tool traces and results, reasoning traces, images, attachments, instructions and full execution state are outside its scope. Empty or oversized transfers must fail clearly without silent truncation. A native same-provider fork remains a separate capability. Verify whether supported servers can inject and reopen an imported-only thread before its first ordinary turn. Direct reopening by known ID and native sidebar discoverability are separate acceptance checks.

Investigate provider selection, supported native text injection and persistence across reload. If native APIs are insufficient, keep the requirement intact and record the feasibility blocker.

## CAP-003 · Historical Response Metadata

Show actual historical response timestamps and reliably attributed model and reasoning effort per response. Preserve attribution across reload, navigation and pagination. Current composer settings and other responses cannot supply missing historical values. Keep unavailable or unspecified values distinct from an explicit value such as effort `none`.

Use actual events, distinguishing user submission from assistant completion when available. Streaming and intermediate messages must not inherit the final response timestamp. Native fork histories can lack the original execution evidence. Distinguish imported transcript attribution from actual destination execution and leave missing evidence unavailable.

Phase 8A recovers historical metadata from supported native storage. Regression checks cover attribution, missing evidence, and settings changes. See the [evidence rules and verification status](historical-response-metadata.md).
