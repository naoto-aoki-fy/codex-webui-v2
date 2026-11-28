# Architecture and scope

Codex WebUI is a static vanilla TypeScript application. The browser speaks directly to Codex App Server through its native WebSocket. Nginx and Tailscale only provide external transport, access and deployment infrastructure.

| Module | Responsibility |
| --- | --- |
| `src/transport/websocket.ts` | Endpoint parsing, raw text frames, socket opening deadline and handler cleanup. |
| `src/rpc/client.ts` | Per-connection request IDs, response correlation, timeouts, frame validation and retirement. |
| `src/codex/` | Native operation shapes, handshake, thread subscriptions and supported server request responses. |
| `src/state/` | Connection and selection, approvals, native Thread → Turn → Item reconciliation and history cursors. |
| `src/storage/preferences.ts` | Browser-local endpoint, selection, drafts, and unconfirmed-send markers. It falls back to page memory when storage fails. |
| `src/ui/` | Structured item rendering, safe text output, and explicit user actions. The timeline uses native turn and item IDs. |

Only Codex persists conversation history. The current connection owns in-memory conversations for opened threads. Opened threads remain subscribed until disconnect so execution and approvals stay actionable while browsing another thread. A new connection retires these subscriptions, then refreshes the list and saved thread. The client also scans loaded threads for pending approval flags. Lifecycle events and completed items take precedence over overlapping history. Older pages fill gaps by ID. Command output renders the latest 64 Ki UTF-16 code units with an omission indicator when needed. Native history retains server-provided data.

A normal page load or back/forward cache restore creates a fresh connection. After a network failure the user can use **Reconnect**. Manual recovery avoids a retry loop against an invalid endpoint or an unavailable proxy. A browser can suspend a healthy connection or delay reporting that it has died. If updates stall after waking the device, reconnect and inspect the refreshed thread. On mobile, use **Connection Settings → Save and Connect** while the socket still appears connected. Mutations always require user action.

A custom endpoint scopes selection, drafts and unconfirmed-send state. The same-origin endpoint retains its original browser keys. Local storage is readable by scripts on the same browser origin. In a shared browser profile, use a dedicated trusted origin and avoid storing credentials in endpoint URLs or drafts.

## Conversation rendering

`src/ui/timeline.ts` owns turn and item nodes. Each item renderer in `src/ui/items.ts` creates its DOM once and updates it from the reconciled item view. History and live events use the same renderers. Add a renderer to the item dispatch when a native item needs its own display. New protocol handling belongs in the wire validator and state layer. Unknown items display their type as text.

The timeline keeps user messages and proposed plans as preformatted text. Agent replies use [Marked](https://marked.js.org/) for CommonMark and GFM tokenization, including tables, strikethrough and line breaks. Marked is a pinned runtime dependency with no transitive dependencies. It provides the parser and the UI maps supported tokens to DOM nodes using text APIs. Raw HTML appears as literal text and Markdown images appear as their alt text. Links use the browser URL parser and permit HTTP, HTTPS and mailto. Links open with opener isolation and without a referrer. Code blocks keep logical code indentation and use Markdown's normalized line endings. Syntax highlighting is outside this phase.

Reasoning disclosures display server-provided summaries and indexed summary updates. Structured execution plans are displayed separately at turn level with the native step statuses. The latest structured plan stays visible for that turn during the connection. The pinned history payload includes proposed plan items when available and has no structured execution plan field.

Command and file details start collapsed and retain their open state through updates. They reset when the timeline is removed on selection or reconnect. Paths, commands, output, and patch lines use text nodes. Native unified diffs get line styling. Code blocks, command output and diffs share copy controls. Copy uses the Clipboard API when available and falls back to selecting a temporary text field. Text remains selectable for manual copying.

Live text deltas are batched per animation frame and update only their affected items. The Markdown renderer lexes the current message on changed frames so incomplete syntax can resolve as text arrives. It retains unchanged leading blocks and can update a top-level code block in place. Link definition changes invalidate earlier Markdown blocks because they can change references throughout the message. Work per update still grows with the length of the active message. Command output appends to a persistent text node while the displayed tail remains within its size limit. Copy uses the full output available to the client, including the full completed snapshot when supplied. The timeline follows live changes near the bottom and leaves readers reviewing older content in place. Selection and disconnect cancel queued rendering. Completed snapshots replace temporary deltas and patch updates.

See [protocol management](protocol.md), [deployment trust and verification](deployment.md), [protected product requirements](product-requirements.md), and the [roadmap](roadmap.md).
