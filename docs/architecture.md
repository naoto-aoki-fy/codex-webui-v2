# Architecture and scope

Codex WebUI is a static vanilla TypeScript application. The browser speaks directly to Codex App Server through its native WebSocket. Nginx and Tailscale only provide external transport, access and deployment infrastructure.

| Module | Responsibility |
| --- | --- |
| `src/transport/websocket.ts` | Endpoint parsing, raw text frames, socket opening deadline and handler cleanup. |
| `src/rpc/client.ts` | Per-connection request IDs, response correlation, timeouts, frame validation and retirement. |
| `src/codex/` | Native operation shapes, handshake, thread subscriptions and capability discovery and server request responses. |
| `src/state/` | Connection and selection, pending requests, composer settings, thread metadata and list cursors, and native Thread → Turn → Item reconciliation. |
| `src/storage/preferences.ts` | Browser-local endpoint, selection, composer preferences, drafts, and unconfirmed-send markers. It falls back to page memory when storage fails. |
| `src/ui/` | Structured item rendering, safe text output, and explicit user actions. The timeline uses native turn and item IDs. |

Only Codex persists conversation history. The current connection owns in-memory conversations for opened threads. Opened threads remain subscribed until disconnect so execution and approvals stay actionable while browsing another thread. A new connection retires these subscriptions, then refreshes the list and saved thread. The client also scans loaded threads for approval and user-input flags. Lifecycle events and completed items take precedence over overlapping history. Older pages fill gaps by ID. Command output renders the latest 64 Ki UTF-16 code units with an omission indicator when needed. Native history retains server-provided data.

A normal page load or back/forward cache restore creates a fresh connection. After a network failure the user can use **Reconnect**. Manual recovery avoids a retry loop against an invalid endpoint or an unavailable proxy. A browser can suspend a healthy connection or delay reporting that it has died. If updates stall after waking the device, reconnect and inspect the refreshed thread. On mobile, use **Connection Settings → Save and Connect** while the socket still appears connected. Mutations always require user action.

A custom endpoint scopes selection, composer preferences, drafts and unconfirmed-send state. The same-origin endpoint retains its original browser keys. Local storage is readable by scripts on the same browser origin. In a shared browser profile, use a dedicated trusted origin and avoid storing credentials in endpoint URLs or drafts.

## Thread management and navigation

`src/state/thread-lists.ts` stores metadata by native ID and keeps ordered membership and opaque cursors for ordinary, pinned, archived and search pages. History stays in `Conversation`. A snapshot records when its request started so later name, status, section, archive and receipt events can take precedence. Search replacement discards late pages. Section notifications for pin changes refresh the ordered pinned window because offset and position data are supplied by a native list read. The active conversation and the pending-request queue can include IDs outside every visible list. On mobile the list and conversation screens both provide access to pending requests.

`src/ui/thread-navigation.ts` uses fragment routes under the existing deployment path. An explicit thread link or `#/` wins on startup. A bare URL restores the endpoint’s saved selection. Selecting a thread or returning to the list adds a browser history entry. The app retains subscriptions and preserves mobile scroll positions while navigating. When an endpoint changes, the browser replaces the current route with the new endpoint’s saved selection or home. An opaque tab-local history scope prevents old entries from resuming threads across that change. Endpoint changes also clear the archived view and search text.

Archive keeps the selected thread on its existing link with a read-only history view. The archive operation checks the latest status of the thread and its stored spawned descendants, alongside local activity and pending requests. Restore re-enables execution after the selected thread resumes. Acknowledged mutations and lifecycle notifications update lists without reading conversation history. When an outcome is uncertain, the app checks the thread’s server state before accepting another management action. A failed reconciliation requires reconnect. Browser storage continues to hold endpoint and composer preferences, drafts, and selection. Native thread metadata and receipts are held in memory for the current connection.

## Composer and pending requests

Execution preferences live in the existing browser storage, keyed by endpoint and native thread ID. New threads inherit their server configuration. The app keeps the thread’s reported model, provider, effort, mode and tier in memory from start, resume and settings notifications. Preferences describe what to request on a future send. Historical response attribution is outside this phase.

The Codex client retrieves catalog pages and collaboration presets. State caches them for the current connection and uses a provider-scoped catalog for a resumed thread when its provider is known. It also checks the thread’s Fast feature flag. `src/state/composer.ts` validates saved choices and builds native turn settings. Discovery runs on connection or when a provider or thread first needs it, with an explicit retry for a failed catalog. Connection retirement discards capability data and pending request objects. Threads, drafts and stored preferences keep their existing endpoint boundaries.

Send and Steer use distinct controls and native operations. Each captures the submitted draft and its revision. An acknowledgment can clear only that submitted revision. The composer stays editable, and the existing interruption action remains available during steering. Unconfirmed delivery requires explicit history review before the next send.

Structured questions and command and file approvals share the same pending request lifecycle. A single request can contain multiple questions. The question dialog retains unsubmitted answers in memory while the request is pending, masks fields marked secret, and drops those fields when the server resolves the request or the connection retires. Answers are sent using the original RPC request ID. Closing the dialog leaves the server request pending.

## Conversation rendering

`src/ui/timeline.ts` owns turn and item nodes. Each item renderer in `src/ui/items.ts` creates its DOM once and updates it from the reconciled item view. History and live events use the same renderers. Add a renderer to the item dispatch when a native item needs its own display. New protocol handling belongs in the wire validator and state layer. Unknown items display their type as text.

The timeline keeps user messages and proposed plans as preformatted text. Agent replies use [Marked](https://marked.js.org/) for CommonMark and GFM tokenization, including tables, strikethrough and line breaks. Marked is a pinned runtime dependency with no transitive dependencies. It provides the parser and the UI maps supported tokens to DOM nodes using text APIs. Raw HTML appears as literal text and Markdown images appear as their alt text. Links use the browser URL parser and permit HTTP, HTTPS and mailto. Links open with opener isolation and without a referrer. Code blocks keep logical code indentation and use Markdown's normalized line endings. Syntax highlighting is outside this phase.

Reasoning disclosures display server-provided summaries and indexed summary updates. Structured execution plans are displayed separately at turn level with the native step statuses. The latest structured plan stays visible for that turn during the connection. The pinned history payload includes proposed plan items when available and has no structured execution plan field.

Command and file details start collapsed and retain their open state through updates. They reset when the timeline is removed on selection or reconnect. Paths, commands, output, and patch lines use text nodes. Native unified diffs get line styling. Code blocks, command output and diffs share copy controls. Copy uses the Clipboard API when available and falls back to selecting a temporary text field. Text remains selectable for manual copying.

Live text deltas are batched per animation frame and update only their affected items. The Markdown renderer lexes the current message on changed frames so incomplete syntax can resolve as text arrives. It retains unchanged leading blocks and can update a top-level code block in place. Link definition changes invalidate earlier Markdown blocks because they can change references throughout the message. Work per update still grows with the length of the active message. Command output appends to a persistent text node while the displayed tail remains within its size limit. Copy uses the full output available to the client, including the full completed snapshot when supplied. The timeline follows live changes near the bottom and leaves readers reviewing older content in place. Selection and disconnect cancel queued rendering. Completed snapshots replace temporary deltas and patch updates.

See [protocol management](protocol.md), [deployment trust and verification](deployment.md), [protected product requirements](product-requirements.md), and the [roadmap](roadmap.md).
