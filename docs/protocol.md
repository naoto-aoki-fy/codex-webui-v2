# App Server protocol

The supported baseline is **Codex CLI and App Server 0.171.0**. The browser connects over the native WebSocket and sends one JSON-RPC message per text frame. The client sends `initialize`, validates the response, then sends `initialized` before synchronizing threads. It opts into experimental APIs for paginated history. See the [App Server protocol guide](https://developers.openai.com/codex/app-server/) and [pinned App Server source](https://github.com/openai/codex/tree/rust-v0.171.0/codex-rs/app-server).

## Native operations in use

| Purpose | Methods and events |
| --- | --- |
| Connection | `initialize`, `initialized` |
| Thread list and subscription | `thread/list`, `thread/loaded/list`, `thread/read`, `thread/start`, `thread/resume`, thread started, name and status notifications |
| Directory validation | `fs/getMetadata` for the working directory before thread creation |
| History and execution | `thread/turns/list`, `turn/start`, `turn/interrupt`, turn lifecycle, item start and completion, assistant and command deltas, file patch updates and execution errors |
| Plans and reasoning summaries | `turn/plan/updated`, `item/plan/delta`, `item/reasoning/summaryPartAdded`, `item/reasoning/summaryTextDelta` |
| Approval | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `serverRequest/resolved` |

The generator lists the exact methods and retained definitions. Runtime checks at the client boundary cover fields consumed by the app. Unknown notification methods are ignored, and unknown item kinds render their type as text. Unsupported server requests receive a method-not-found error. Malformed supported requests receive an invalid-parameters error.

## Regeneration and compatibility

```sh
/path/to/codex --version
npm run protocol:generate -- /path/to/codex
npm run typecheck
npm test
npm run test:browser
npm run build
```

The script checks the CLI version, runs the official `app-server generate-ts --experimental` command and retains the selected methods and transitively referenced types under `src/protocol/generated/`. Review that diff and commit it with any required client changes. Keep generated files machine-produced. For an intentional upgrade, review the upstream protocol changes first and update the generator pin and this document together. Run the checks above and exercise initialization, discovery, history pagination, reconnect during execution and both approval kinds with a disposable server and workspace. Verify actual model execution separately.

An initialization or response-shape failure can indicate an incompatible version. A method-not-found response can indicate a missing or disabled API. The browser can report socket failure, close codes, timeouts and RPC codes. HTTP upgrade status and proxy details are available from the browser Network panel and proxy logs. Avoid sharing raw WebSocket payloads and server logs that contain private data.

## Known limits

- App Server is the authority on execution and stored history. Snapshots and deltas have no common item revision or delta offset. A partial stream after reconnect can be incomplete or overlap its snapshot. A final item replaces the partial view. If resume fails, stored history may be available read-only and the thread can be retried.
- Structured execution plans are live, turn-scoped notifications in 0.171.0. Historical proposed plan items carry their own text. Reasoning uses the summary field and summary notifications.
- A lost or invalid reply is an ambiguous outcome. The client has no native prompt idempotency key or lookup for an unacknowledged `turn/start`. It keeps the draft, refreshes the selected thread and requires explicit history review before another send. Users should similarly check server state before repeating an uncertain thread creation, interrupt or approval.
- Reconnect creates a new connection and resumes the selected thread. Loaded threads reported as waiting for approval are also resumed so the server can reissue eligible outstanding requests. Old request objects are invalid. A response has no separate RPC acknowledgment. A request already resolved, canceled, or lost on server restart can only be reviewed through the state the server still exposes.
- An empty newly created thread may have no stored rollout and may disappear after restart. An acknowledgment can also arrive before execution begins. The Stop control waits for an active history turn or live execution evidence.
- Multiple clients can act independently. Local duplicate guards cover this page's outstanding actions and the locally saved unconfirmed-send marker. They do not provide cross-client atomicity.
