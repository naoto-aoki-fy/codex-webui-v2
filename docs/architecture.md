# Architecture and scope

Codex WebUI is a static vanilla TypeScript application. The browser speaks directly to Codex App Server through its native WebSocket. Nginx and Tailscale only provide external transport, access and deployment infrastructure.

| Module | Responsibility |
| --- | --- |
| `src/transport/websocket.ts` | Endpoint parsing, raw text frames, socket opening deadline and handler cleanup. |
| `src/rpc/client.ts` | Per-connection request IDs, response correlation, timeouts, frame validation and retirement. |
| `src/codex/` | Native operation shapes, handshake, thread subscriptions and supported server request responses. |
| `src/state/` | Connection and selection, approvals, native Thread → Turn → Item reconciliation and history cursors. |
| `src/storage/preferences.ts` | Browser-local endpoint, selection, drafts, and unconfirmed-send markers. It falls back to page memory when storage fails. |
| `src/ui/` | Safe text rendering, explicit user actions, and timeline nodes keyed by server ID. Streaming changes are batched per animation frame. |

Only Codex persists conversation history. The current connection owns in-memory conversations for opened threads. Opened threads remain subscribed until disconnect so execution and approvals stay actionable while browsing another thread. A new connection retires these subscriptions, then refreshes the list and saved thread. The client also scans loaded threads for pending approval flags. Lifecycle events and completed items take precedence over overlapping history. Older pages fill gaps by ID. Command output renders the latest 64 Ki UTF-16 code units with an omission indicator when needed. Native history retains server-provided data.

A normal page load or back/forward cache restore creates a fresh connection. After a network failure the user can use **Reconnect**. Manual recovery avoids a retry loop against an invalid endpoint or an unavailable proxy. A browser can suspend a healthy connection or delay reporting that it has died. If updates stall after waking the device, reconnect and inspect the refreshed thread. On mobile, use **Connection Settings → Save and Connect** while the socket still appears connected. Mutations always require user action.

A custom endpoint scopes selection, drafts and unconfirmed-send state. The same-origin endpoint retains its original browser keys. Local storage is readable by scripts on the same browser origin. In a shared browser profile, use a dedicated trusted origin and avoid storing credentials in endpoint URLs or drafts.

The current MVP implements native threads, paginated history, plain text responses, command and file-change decisions, and interruption. Add future item renderers in `src/ui/items.ts` with targeted support for their native events. See [protocol management](protocol.md), [deployment trust and verification](deployment.md), [protected product requirements](product-requirements.md), and the [roadmap](roadmap.md).
