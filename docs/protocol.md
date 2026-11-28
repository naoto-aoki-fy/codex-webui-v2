# App Server protocol

The supported baseline is **Codex CLI and App Server 0.171.0**. The browser connects over the native WebSocket and sends one JSON-RPC message per text frame. The client sends `initialize`, validates the response, then sends `initialized` before synchronizing threads. It opts into experimental APIs for paginated history, collaboration modes and structured user input. See the [App Server protocol guide](https://developers.openai.com/codex/app-server/) and [pinned App Server source](https://github.com/openai/codex/tree/rust-v0.171.0/codex-rs/app-server).

## Native operations in use

| Purpose | Methods and events |
| --- | --- |
| Connection | `initialize`, `initialized` |
| Thread list and subscription | `thread/list`, `thread/loaded/list`, `thread/read`, `thread/start`, `thread/resume`, thread started, name and status notifications |
| Directory validation | `fs/getMetadata` for the working directory before thread creation |
| History and execution | `thread/turns/list`, `turn/start`, `turn/steer`, `turn/interrupt`, turn lifecycle, item start and completion, assistant and command deltas, file patch updates and execution errors |
| Composer capabilities | `model/list`, `collaborationMode/list`, `experimentalFeature/list`, `thread/settings/updated` |
| Plans and reasoning summaries | `turn/plan/updated`, `item/plan/delta`, `item/reasoning/summaryPartAdded`, `item/reasoning/summaryTextDelta` |
| Server requests | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/tool/requestUserInput`, `serverRequest/resolved` |

The generator lists the exact methods and retained definitions. Runtime checks at the client boundary cover fields consumed by the app. Unknown notification methods are ignored, and unknown item kinds render their type as text. Unsupported server requests receive a method-not-found error. Malformed supported requests receive an invalid-parameters error.

## Composer and execution settings

- `model/list` supplies native picker IDs, model slugs, visibility, order, descriptions, the `isDefault` marker, and reasoning and tier capabilities. The app follows `nextCursor` and omits hidden models. It stores the picker ID and sends the model slug. When a thread reports a provider, discovery uses that provider. If a catalog cannot be loaded, the user can retry it or send using the thread’s effective model and effort.
- `thread/start` and `thread/resume` keep their existing server configuration. Composer selections take effect on a subsequent `turn/start`. Automatic model and effort choices normally omit overrides and inherit the thread’s effective values. To choose the advertised server-default model explicitly, select its catalog entry. The model-default effort sends the advertised default. An explicit `none` is a distinct value and is accepted only if advertised. If the model changes or a saved effort becomes incompatible, the composer uses the advertised model default when available. Native model, effort and collaboration mode overrides can become sticky for subsequent turns.
- `collaborationMode/list` advertises native presets, including `plan` and `default` when available. A selected mode uses `turn/start.collaborationMode` with the resolved model and effort, and `developer_instructions: null` to request the server’s built-in instructions. This native object takes precedence over the standalone model and effort fields. The existing plan timeline renders server-emitted plans.
- Fast requires the thread’s enabled `fast_mode` feature from `experimentalFeature/list` and the `priority` entry in that model’s provider-scoped `serviceTiers`. The composer sends `serviceTierForTurn: "priority"` for Fast and `"default"` for explicit Standard speed. Automatic omits the field and inherits the thread tier. Per-turn tier settings preserve the sticky thread tier. Catalog and feature metadata describe what the server advertises. Availability, performance and usage depend on the configured provider and account.
- `turn/steer` sends text input and the running turn’s `expectedTurnId`. The server rejects an ended or superseded turn. A late rejection leaves the draft for an explicit action. An uncertain result also requires history review. The browser never retries steering or converts it to a new turn.
- `item/tool/requestUserInput` uses the normal server-request correlation and resolution flow. The response maps each question ID to an `answers` array. Choices use the native option label. Free-text answers use the pinned client’s `user_note: ` convention. An advertised Other answer uses the native client’s `None of the above` label and the free-text entry. The dialog has no protocol cancellation action. Asynchronous questions carried in agent-message items are a separate native mechanism and are outside this implementation.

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
- Reconnect creates a new connection and resumes the selected thread. Loaded threads reported as waiting for approval or user input are also resumed. App Server 0.171.0 replays still-pending structured user-input requests from the live thread, as verified after disconnect and resume during a blocking Plan Mode question. The browser keeps no durable answer queue. A response has no separate RPC acknowledgment. Requests already resolved, canceled, or lost on server restart may no longer be available.
- An empty newly created thread may have no stored rollout and may disappear after restart. An acknowledgment can also arrive before execution begins. The Stop control waits for an active history turn or live execution evidence.
- Multiple clients can act independently. Local duplicate guards cover this page's outstanding actions and the locally saved unconfirmed-send marker. They do not provide cross-client atomicity. The pinned `turn/start` can add input when another client starts a turn concurrently. Explicit `turn/steer` has its own expected-turn guard.

## Phase 3 verification

Vitest and mocked Chrome cover pagination and capability checks, per-thread and endpoint storage, settings selection, steering, structured questions, approval behavior and mobile layout. A disposable 0.171.0 App Server on loopback with a local Responses fixture exercised the native WebSocket protocol. It returned paginated catalogs and feature metadata, applied Plan Mode and model and effort overrides, sent the advertised Fast tier to the fixture, accepted steering, rejected stale steering, and replayed a pending blocking question after reconnect. A second subscribed client observed the question’s resolution. Authenticated provider behavior, real Fast eligibility and remote deployment acceptance remain pending.
