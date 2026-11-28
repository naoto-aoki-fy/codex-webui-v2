# App Server protocol

The supported baseline is **Codex CLI and App Server 0.171.0**. The browser connects over the native WebSocket and sends one JSON-RPC message per text frame. The client sends `initialize`, validates the response, then sends `initialized` before synchronizing threads. It opts into experimental APIs for paginated history, collaboration modes, structured user input, message search and read receipts. See the [App Server protocol guide](https://developers.openai.com/codex/app-server/) and [pinned App Server source](https://github.com/openai/codex/tree/rust-v0.171.0/codex-rs/app-server).

## Native operations in use

| Purpose | Methods and events |
| --- | --- |
| Connection | `initialize`, `initialized` |
| Thread list and subscription | `thread/list`, `thread/loaded/list`, `thread/read`, `thread/start`, `thread/resume`, thread started, name and status notifications |
| Thread management | `thread/name/set`, `thread/archive`, `thread/unarchive`, `threadSection/list`, `thread/section/move`, `thread/search`, `thread/readState/update` and associated notifications |
| Projects and assignment | `project/list`, `project/read`, `project/create`, `project/update`, `project/move`, `project/delete`, `thread/metadata/update`, `project/changed`, `thread/project/updated` |
| Workspace selection | `fs/readDirectory`, `fs/getMetadata`, and optional `environment/info` for the local environment’s initial cwd |
| History and execution | `thread/turns/list`, `turn/start`, `turn/steer`, `turn/interrupt`, turn lifecycle, item start and completion, assistant and command deltas, file patch updates and execution errors |
| Composer capabilities | `model/list`, `collaborationMode/list`, `experimentalFeature/list`, `thread/settings/updated` |
| Plans and reasoning summaries | `turn/plan/updated`, `item/plan/delta`, `item/reasoning/summaryPartAdded`, `item/reasoning/summaryTextDelta` |
| Server requests | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/tool/requestUserInput`, `serverRequest/resolved` |

The generator lists the exact methods and retained definitions. Runtime checks at the client boundary cover fields consumed by the app. Unknown notification methods are ignored, and unknown item kinds render their type as text. Unsupported server requests receive a method-not-found error. Malformed supported requests receive an invalid-parameters error.

## Thread management

| Capability | Native contract |
| --- | --- |
| Rename | `thread/name/set` accepts a nonblank name and trims surrounding whitespace. Its empty result acknowledges the write. The client uses the exact name from `thread/name/updated` or a targeted `thread/read`. Archived threads must be restored before renaming. |
| Archive and restore | `thread/archive` archives the thread and its spawned descendants. `thread/unarchive` returns the restored thread. `thread/archived` and `thread/unarchived` carry IDs. Archived browsing uses `thread/list` with `archived: true`. Archive membership is inferred from the filtered native result because `Thread` has no archive field. When an archived link cannot resume, the browser checks the ID with `includedThreadIds` and opens `thread/turns/list` for read-only history. |
| Pinned section | The client finds the built-in section through paginated `threadSection/list`, using the fixed [0.171.0 section identity](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/state/src/lib.rs). It lists members with `sectionId` and ascending `section_position`. `thread/section/move` appends when `beforeThreadId` is omitted and removes section membership when `sectionId` is null. `thread/section/changed` gives the destination but omits position, so affected pin pages are reloaded. |
| Search | **Titles** uses the native `thread/list.searchTerm` substring filter. The local fixture matched explicit names and indexed preview text, with case-sensitive matching. **Messages** uses the experimental `thread/search` API for case-insensitive literal matches in persisted user and assistant messages. The active or archived view scopes both searches. Sidebar lists include the endpoint’s threads across model providers. Message results use descending `updated_at` order. Tool output and live text that has yet to be persisted are outside message search. |
| Read receipts | `thread/list.readStates` and `thread/read.readState` expose eligible durable local receipts. A non-null `firstUnread` marks an unread thread. The user can explicitly mark a row read or unread using `thread/readState/update` with its observed `expectedRevision`. Conflicts trigger a fresh metadata read and require a new user action. `thread/readState/changed` synchronizes other clients. Selecting, listing and resuming threads leave receipts alone. |

A move to Pinned replaces any existing section membership. Project assignment is a separate native field. Codex retains pinned membership when archiving; the pin becomes visible again on restoration. Discovery hides pin actions when the server lacks the built-in section. A deleted-thread notification prunes the row and returns to the list if the thread was selected. This client exposes no deletion action.

The server has no atomic idle-only archive option. The browser checks native activity before sending the mutation and keeps its local prompt controls guarded while archive is pending. Another client can still start work between the check and the archive RPC. The pinned server’s default `created_at` message-search cursor can omit or repeat results at a page boundary. The verified `updated_at` cursor retains subsecond precision. The client follows opaque cursors and stops on repeated cursors.

## Projects and workspace selection

| Capability | Native contract |
| --- | --- |
| Discovery | `project/list` uses opaque cursors. **Recent activity** requests `recencyAt` / `desc`, which places projects with no target threads last. **Manual order** requests `position` / `asc`. The client uses the same sort for every page and renders the returned order. The server keeps numeric positions internal. `project/read` fetches one record by ID. |
| Create and edit | `project/create` takes a name, a list of `{ path }` roots, optional string-valued metadata and a client-generated idempotency key. `project/update` independently accepts a name, a replacement roots array and a replacement metadata object. Identical names and roots across projects are allowed. The server rejects repeated roots resolving to the same location within a project. Editing roots leaves existing cwd values intact. |
| Ordering and delete | `project/move` inserts before `beforeProjectId` or appends with null. Moves are enabled after the manual list has loaded successfully and the ↑ / ↓ controls appear in expanded projects in Manual order. `project/delete` removes the project and clears its members’ assignments while preserving threads, history, sections and workspace files. The client uses explicit deletion confirmation. `project/changed` reports creation, updates including reorder, and deletion. |
| Assignment | `thread/metadata/update.projectId` takes an existing project ID or the empty string to clear. `thread/project/updated` reports the resulting ID or null. Assignment leaves the thread ID, cwd and section intact. The local server requires a stored rollout for reassignment. Archived stored threads can be reassigned. |
| Project-aware creation | `thread/start` accepts both `projectId` and `cwd` in one RPC. WebUI validates cwd first, checks the returned assignment, and opens the returned thread through normal navigation. An assignment mismatch leaves that thread accessible for recovery through **Move to Project** after the first turn is stored. A brand-new thread can be absent from native lists until its first turn is stored. WebUI leaves prompt submission to the user. |
| Listing and search | `thread/list` filters by native `projectId` across providers and supports the title search filter. Omission queries all projects and null selects unassigned. Global message search keeps descending `updated_at` pagination because `thread/search` has no project filter in 0.171.0. |
| Directory selection | `fs/readDirectory` returns child names and directory flags. The picker constructs navigation paths using `initialize.platformFamily` and validates a selected path with `fs/getMetadata.isDirectory`. Both calls address the App Server’s local filesystem and use absolute paths. Server permissions and symlink resolution apply. Manual entry works when listing is unavailable and metadata validation is supported. |
| Initial directory | The picker offers project roots and the endpoint’s last acknowledged thread workspace. With neither available, it can ask `environment/info` for the reserved native `local` environment and use its reported file URI. If this is unavailable, the user enters an absolute path. The pinned API takes a known environment ID and provides no general environment list. The filesystem methods have no environment selector. |

Project discovery and project-thread pages fail independently of the ordinary thread list. The browser stores the project sort preference per connection destination and defaults to Recent activity when the saved value is missing or invalid. Changing the sort starts a new first-page request and discards superseded responses. The sidebar retains the displayed projects, their expanded state and loaded thread pages during the refresh, and restores focus to the selector if it had focus. Reconnects, notification refreshes and retries use the current sort. Unsupported project discovery shows a capability message and leaves existing thread management available. Writes are never replayed automatically. When a thread start cannot be confirmed, the client refreshes visible threads and asks the user to reconnect before starting another. Project reads and writes provide no compare-and-swap precondition. The editor checks for changed fields before submitting, with a race window between that check and update.

The general regular list uses `thread/list` with `sortKey` set to `updated_at` or `created_at` and `sortDirection` set to `asc` or `desc`. Title ordering uses displayed titles across retrieved regular and project pages and keeps the current retrieval order and cursor. A connection starts with `updated_at` / `desc` when the saved order is a title order or there is no valid saved setting. While connected, a change to the native sort pair restarts only the general regular list from a null cursor. During a disconnect, available rows remain visible and the new sort takes effect on the next connection. Project pages, pinned order, search and archives keep their own request parameters and cursors.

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


## Phase 4 verification

Vitest covers native request shapes, metadata and receipt ordering, duplicate rows, pagination, stale responses and endpoint retirement. Mocked Chrome covers native management actions, archive restoration, search, running work and pending approvals, keyboard and mobile controls, clipboard links and Back/Forward under a repository path.

A disposable loopback App Server running Codex 0.171.0 with a local Responses fixture verified exact rename text, title and message search, message pagination across distinct and same-second creation times, native section discovery and ordering, archive filtering and read-only history, restore, unpin, receipt conflicts and cross-client notifications. A new native client confirmed restored pin membership and receipt persistence. The production build served under `/codex-webui-v2/` in Chrome also verified rename, native read receipts, pinning, archive, archived deep-link reload and restore through a loopback test proxy connected to that App Server. Authenticated provider, hosted Pages publication for Phase 4, production proxy and remote tailnet acceptance remain pending.


## Phase 5 verification

Vitest covers stale project snapshots, endpoint isolation, repeated cursors, independent membership and receipts, deletion reconciliation, uncertain mutations and Unix and Windows path construction. Mocked Chrome covers project management, directory navigation and failures, mobile and keyboard flows, assignment with pin and archive, title filtering and running-thread navigation.

Project sort verification passed type checking and the production build. Unit tests cover the default and invalid preference fallback, restoration per destination, pagination, superseded responses, retry and notification refreshes, and move guards. Mocked Chrome used distinct activity and manual orders to verify switching, focus and collapse preservation, reload and both move directions. Native verification of the new sort selector is pending.

A disposable Linux App Server 0.171.0 with a local Responses fixture verified paginated project reads, duplicate names and roots across projects, empty projects, metadata and root updates, ordering, native thread start with a project, membership notifications and reassignment of running and archived threads. The fixture also checked the initial local environment URI, Unicode directory paths, symlink metadata and directory listing errors. A fresh native connection confirmed that project deletion clears membership while retaining pinning, history, cwd and workspace files. The production build in Chrome exercised the native server through a loopback test proxy under a repository path. It verified the directory picker, project creation and editing, reorder, project-aware thread creation, cross-client assignment, reload, pinning, and safe project deletion. Native Windows, authenticated provider and remote deployment acceptance remain pending.
