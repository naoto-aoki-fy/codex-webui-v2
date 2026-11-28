# Architecture and scope

## Responsibilities

| Module | Responsibility |
| --- | --- |
| `transport/websocket.ts` | Replaceable raw-message transport with opening deadline and disconnect handling. The constructor accepts a WebSocket URL or path and defaults to `/codex/ws`. |
| `rpc/client.ts` | Correlation, timeouts and cleanup for client requests. Dispatches notifications and server requests independently. |
| `codex/client.ts` | Typed RPC calls, `initialize` followed by `initialized`, native thread subscriptions and approval replies. |
| `state/` | Connection and active thread, server thread → turn → item data, history cursors, running turns and approvals. Session-scoped clients fence stale replies. |
| `storage/preferences.ts` | Selected thread ID and per-thread drafts in browser local storage, with a memory fallback. |
| `ui/` | DOM interaction and rendering. Turn and item nodes are keyed by server ID, and a streamed fragment updates its item directly. |

Only Codex persists conversation history. Thread creation and resume subscribe the current connection to that thread. Opened threads stay subscribed until disconnect so approvals stay actionable while browsing another thread. Reloading, reconnecting, or saving connection settings starts a fresh RPC session, reloads the thread list, and resumes the saved thread. The UI checks loaded threads for pending approvals on connection, including threads outside the first page of history. It resumes threads flagged as awaiting approval so Codex can replay those requests. The browser stores the endpoint locally and keys each selection and draft by endpoint. The same-origin endpoint retains the original storage keys. Requests that failed or timed out may have succeeded remotely. Review history before resubmitting a retained draft. Mutation requests are sent only on explicit actions.

## Protocol baseline

The protocol is pinned to **Codex CLI 0.171.0**. The [official App Server documentation](https://developers.openai.com/codex/app-server/) covers the handshake, thread lifecycle, and native approvals. The generated files are derived from the pinned CLI with its experimental definitions enabled. The regeneration script keeps the used operations and the transitive types they depend on.

```sh
npm run protocol:generate -- /path/to/codex
```

The client opts into experimental APIs for paginated history. Thread selection uses `thread/resume` with an initial page and uses `thread/turns/list` for remaining pages. If resume fails and history is still available, the thread opens read-only and can be retried. History and streaming events are reconciled by ID. A completed item provides the final authoritative text. Deltas have no offsets, so an in-progress item restored mid-stream can show incomplete or overlapping text until the server supplies its completed item.

An empty new thread may have no stored rollout yet. The server can omit it from history after a reload until the first prompt creates a rollout. The Stop control waits for a native start event, live item activity, or an active turn in history. The `turn/start` reply can arrive before Codex starts execution.

Direct native WebSocket smoke tests used a disposable 0.171.0 server and a local model fixture. They exercised initialization, prompt streaming, interruption, reconnect, history recovery and a command approval followed by an explicit decline. A Chrome smoke test exercised the browser with a mocked WebSocket, including approval controls and draft recovery. An authenticated model session through Nginx and native file-change approval delivery remain to be verified.

## MVP and extensions

The UI supports thread creation, listing, resumption, paginated history, text prompts and incremental responses, turn interruption, and one-time command and file-change decisions. Command output and file paths appear as plain text. Unsupported items show their type. Unsupported server requests receive a method-not-found reply. Approval controls expose only one-time acceptance, decline or cancel when the server offers them. An unsupported approval decision can be handled in another compatible Codex client.

Extend `ui/items.ts` with an item renderer. When an item needs its own live events, add the native notification to the generation script and handle it in `state/app.ts`. Keep wire handling in the transport, RPC, and Codex client layers.

The reference Vue application remains in its [original repository](https://github.com/naoto-aoki-fy/codex-webui/tree/7f43ec1b7a5382da24b92f94db00742fd8b0b994). Its protected requirements are part of the roadmap:

- **CAP-001 Fork and Revert** preserves the original conversation and restores the chosen prompt as an editable draft in a separate thread.
- **CAP-002 Portable Fork** transfers readable history to a selected provider for continuation and retains the imported history.
- **CAP-003 Historical Response Metadata** preserves trustworthy timestamps, model and reasoning effort for individual historical responses.

Native Projects, pinning and archive management, model and reasoning controls, advanced Markdown, attachments, workspace browsing, Git and worktrees, advanced diffs, Skills, MCP, plugins, account and usage views, multi-server management, and PWA or offline support are deferred. [Protected product requirements](https://github.com/naoto-aoki-fy/codex-webui/blob/7f43ec1b7a5382da24b92f94db00742fd8b0b994/docs/product-requirements.md)
