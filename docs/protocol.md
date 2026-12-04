# App Server protocol

The supported baseline is **Codex CLI and App Server 0.171.0**. The browser connects over the native WebSocket and exchanges one JSON-RPC message per WebSocket message. The client sends `initialize`, validates the response, then sends `initialized` before synchronizing threads. It opts into experimental APIs for paginated history, collaboration modes, structured user input, message search, read receipts and the adopted Phase 9 capabilities. See the [App Server protocol guide](https://developers.openai.com/codex/app-server/) and [pinned App Server source](https://github.com/openai/codex/tree/rust-v0.171.0/codex-rs/app-server).

## WebSocket compression

When the saved endpoint preference disables compression, the browser starts with a protocol-free text connection and skips codec loading. Endpoints without an explicit opt-out use automatic negotiation.

With automatic negotiation, the browser offers `codex-json` first and `codex-zstd-stream-v1` second. This keeps text as the default for proxies that select the first offered protocol. On `/codex/ws`, the bundled Nginx templates remove the browser subprotocol header from the upstream request and translate a compression offer to `X-Codex-App-Server-Compression: zstd-stream-v1`. An exact upstream echo selects `codex-zstd-stream-v1`. When the upstream omits the header, Nginx selects `codex-json` if offered. Protocol-free clients receive plain text without a subprotocol. If the offered upgrade fails or the compression module fails to load or initialize, WebUI tries the same URL once without subprotocols under the original connection deadline. RPC starts after the final socket and any selected codec are ready. If the socket closes or times out during module loading, WebUI skips codec initialization for that connection. The transport discards codec instances that finish initializing after the socket closes or times out. A decode error terminates the connection. [Pinned transport specification](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server-transport/src/websocket_compression.rs) · [Pinned feature flag tests](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server/tests/suite/v2/connection_handling_websocket_compression_tests.rs)

The compressed path sends each UTF-8 JSON-RPC message as a binary WebSocket message, beginning with `initialize`. Each direction has its own Zstandard stream. Each send flushes the stream, and disconnection discards both streams. The browser send window is 512 KiB at compression level −7, within App Server's 1 MiB limit. The receiver checks the stream header, decodes complete blocks with a 64 MiB per-message limit, and closes on decoding errors, invalid UTF-8, or a message type inconsistent with negotiation. RPC still sees strings.

Both the direct page transport and the SharedWorker import the zstd module only after the server selects `codex-zstd-stream-v1`. A protocol-free connection or a `codex-json` selection skips the module and the CDN binding. For production, Vite first bundles the codec and its dependencies as one ES module at `assets/zstd-<hash>.js`. The hash reflects the generated module. The page build emits the file once, and the page and SharedWorker bundles both import it by a relative path from their shared assets directory. This resolves to the same URL under deployment subpaths. Each connection creates its own streams. The development server and Vitest resolve the original TypeScript modules directly.

After the module loads, codec initialization fetches the pinned `zstd-codec@0.1.5` binding from jsDelivr with SHA-384 integrity verification. The download has a four-second timeout and omits credentials and referrer data. The loader changes the verified WASM streaming mode from `ZSTD_e_continue` to `ZSTD_e_flush` because the package's `flush()` otherwise leaves short inputs buffered. Download, integrity, and runtime startup failures go through the connection fallback. The binding uses JavaScript code generation during startup, which `script-src 'self' 'wasm-unsafe-eval'` blocks even though it permits WASM. Revalidate the integrity pin, patch, and native round trip before upgrading the codec. [Pinned CDN binding](https://cdn.jsdelivr.net/npm/zstd-codec@0.1.5/lib/zstd-codec-binding-wasm.js)

- **Unit and mocked Chrome.** Compression round-trip tests require access to the pinned CDN asset. Vitest covers shared history, UTF-8, stream reset, invalid frames, the receive limit, and disconnection and timeout during module loading and codec initialization. Chrome negotiates binary and text with a loopback fixture and retries once without subprotocols on a legacy upgrade, a failed module request or a corrupt CDN response. A fresh production build test checks that both dynamic imports resolve to the only emitted zstd module. Chrome loads the production bundles from `/codex-webui-v2/` and verifies that the page and SharedWorker request the same module URL and exchange compressed RPCs with a loopback WebSocket fixture. Both transports skip the module when compression is disabled or JSON is selected. An HTTP 404 for the module leaves the compression-selected socket without RPCs and both transports complete initialization and thread listing over text. Switching endpoints sends one `initialize` on each successful connection and preserves the no-replay guarantee for thread renames.
- **Local native Chrome.** Chrome ran the production build, fetched the codec from the CDN and completed `initialize` and the SQLite-backed thread list against App Server 0.171.0 through rootless Nginx 1.20.1. Chrome DevTools Protocol traces confirmed binary messages in both directions and a 512 KiB browser send window. A disabled server and a legacy proxy configuration both completed the same flow over text without fetching the codec. A protocol-free client also received text through updated Nginx with compression enabled upstream. All three templates passed `nginx -t` after setting local test paths and listeners. Hosted Pages, remote Tailscale and authenticated production TLS verification remain pending.
- **CSP and response headers.** With that policy on the production build and App Server 0.171.0 behind local Nginx 1.20.1, Chrome fetched the CDN asset and sent no RPC on the compression-selected socket. It then completed `initialize` and the SQLite-backed thread list over one protocol-free text connection. The deployment snippet passed `nginx -t` and preserved both example headers on `/codex/ws` responses for HTTP 101 and an Origin-rejected HTTP 403. The compression-selected 101 contained exactly one subprotocol.

## Native operations in use

| Purpose | Methods and events |
| --- | --- |
| Connection | `initialize`, `initialized` |
| Thread list and subscription | `thread/list`, `thread/loaded/list`, `thread/read`, `thread/start`, `thread/resume`, thread started, name and status notifications |
| Native conversation forks | `thread/fork`, `thread/started`, `thread/turns/list` |
| Subagent conversations | Descendant-filtered `thread/list`, `thread/turns/list`, `collabAgentToolCall` and `subAgentActivity` item lifecycle |
| Thread management | `thread/name/set`, `thread/archive`, `thread/unarchive`, `threadSection/list`, `thread/section/move`, `thread/search`, `thread/readState/update` and associated notifications |
| Projects and assignment | `project/list`, `project/read`, `project/create`, `project/update`, `project/move`, `project/delete`, `thread/metadata/update`, `project/changed`, `thread/project/updated` |
| Workspace selection and file discovery | `fs/readDirectory`, `fs/getMetadata`, `fuzzyFileSearch`, and optional `environment/info` for the local environment’s initial cwd |
| Command-assisted file operations | `command/exec`, `command/exec/write`, `command/exec/outputDelta`, `command/exec/terminate` |
| History and execution | `thread/turns/list`, `thread/items/list`, `thread/items/read`, `turn/start`, `turn/steer`, `turn/interrupt`, turn lifecycle, item start and completion, assistant and command deltas, file patch updates and execution errors |
| Composer capabilities | `model/list`, `collaborationMode/list`, `experimentalFeature/list`, `thread/settings/updated` |
| Run configuration and usage | `thread/settings/updated`, `thread/tokenUsage/updated`, `thread/compact/start`, canonical `contextCompaction` item lifecycle |
| Connection details | `account/read`, `account/updated`, `account/rateLimits/read`, `account/rateLimits/updated`, `memory/status`, `remoteControl/status/read`, `remoteControl/status/changed`, `remoteControl/client/list` |
| Background processes | `thread/backgroundTerminals/list`, `thread/backgroundTerminals/terminate` |
| Tool catalogs | `mcpServerStatus/list`, `config/mcpServer/reload`, `mcpServer/startupStatus/updated`, `skills/list`, `skills/config/write`, `skills/changed`, `plugin/installed`, `plugin/read`, `app/list`, `app/list/updated` |
| Provider capabilities | `modelProvider/capabilities/read` |
| Thread goals | `thread/goal/get`, `thread/goal/set`, `thread/goal/clear`, `thread/goal/updated`, `thread/goal/cleared` |
| Inline review | `review/start`, native turn and item lifecycle, `turn/interrupt` |
| Plans and reasoning summaries | `turn/plan/updated`, `item/plan/delta`, `item/reasoning/summaryPartAdded`, `item/reasoning/summaryTextDelta` |
| Server requests | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/tool/requestUserInput`, `serverRequest/resolved` |

The generator lists the exact methods and retained definitions. Runtime checks at the client boundary cover fields consumed by the app. Unknown notification methods are ignored, and unknown item kinds render their type as text. Unsupported server requests receive a method-not-found error. Malformed supported requests receive an invalid-parameters error.

## Thread management

| Capability | Native contract |
| --- | --- |
| Rename | `thread/name/set` accepts a nonblank name and trims surrounding whitespace. Its empty result acknowledges the write. The client uses the exact name from `thread/name/updated` or a targeted `thread/read`. Archived threads must be restored before renaming. |
| Archive and restore | `thread/archive` archives the thread and its spawned descendants. `thread/unarchive` returns the restored thread. `thread/archived` and `thread/unarchived` carry IDs. Archived browsing uses the SQLite list with the archive filter. Sidebar lifecycle updates use the same filter for IDs outside the loaded pages. When an archived link cannot resume, the browser checks the ID with `includedThreadIds` and opens `thread/turns/list` for read-only history. |
| Pinned section | The client uses the fixed [0.171.0 section identity](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/state/src/lib.rs) to find the section in SQLite and list its members in ascending `section_position`. Older schemas can use paginated `threadSection/list` for discovery and `thread/list` for membership. `thread/section/move` appends when `beforeThreadId` is omitted and removes section membership when `sectionId` is null. `thread/section/changed` gives the destination but omits position, so affected pin pages are reloaded. |
| Search | **Titles** uses the indexed substring filter on name, title and preview, with native `thread/list.searchTerm` for compatibility. Both paths match case-sensitively. **Messages** uses the experimental `thread/search` API for case-insensitive literal matches in persisted user and assistant messages. The active or archived view scopes both searches. Sidebar lists include the endpoint’s threads across model providers. Message results use descending `updated_at` order. Tool output and live text that has yet to be persisted are outside message search. |
| Read receipts | SQLite sidebar rows and the native `thread/list.readStates` and `thread/read.readState` fields expose eligible durable local receipts. A non-null `firstUnread` marks an unread thread. The user can explicitly mark a row read or unread using `thread/readState/update` with its observed `expectedRevision`. Conflicts trigger a fresh metadata read and require a new user action. `thread/readState/changed` synchronizes other clients. A list or search selection, direct thread link, or browser Back or Forward marks an unread conversation as read once its history is displayed. Archived conversations use the same action. Listing, background history reads, startup restoration and reconnect leave receipts alone. |

A move to Pinned replaces any existing section membership. Project assignment is a separate native field. Codex retains pinned membership when archiving; the pin becomes visible again on restoration. Discovery hides pin actions when the server lacks the built-in section. A deleted-thread notification prunes the row and returns to the list if the thread was selected. This client exposes no deletion action.

The server has no atomic idle-only archive option. The browser checks native activity before sending the mutation and keeps its local prompt controls guarded while archive is pending. Another client can still start work between the check and the archive RPC. The pinned server’s default `created_at` message-search cursor can omit or repeat results at a page boundary. The verified `updated_at` cursor retains subsecond precision. The client follows opaque cursors and stops on repeated cursors.

## Subagent conversations

The header list pages through `thread/list` with the selected `ancestorThreadId`, `sourceKinds: ["subAgentThreadSpawn"]`, `archived: false` and all model providers. Each row uses the spawned agent path, then its nickname and role, then its Thread ID. The list can read one recent `thread/turns/list` summary per child with up to four reads in flight. Opening a specific child uses the ordinary resume and history flow. The pre-archive check continues to query both active and archived descendants across all sources.

List rows and delegation items use the native child ID. `collabAgentToolCall.receiverThreadIds` supplies the targets for each operation, and `subAgentActivity.agentThreadId` supplies its activity target. Live waits retain the targets from their start when the completion reports a subset. Saved history exposes the IDs present in the saved item. App Server 0.171.0 can persist only the wait completion subset. If a saved event has no target IDs, its operation summary remains available. [Pinned wait implementation](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/core/src/tools/handlers/multi_agents/wait.rs)

A completed `spawnAgent` operation acknowledges the launch. Per-child `agentsStates`, activity items and child turn results supply outcome evidence. An idle thread without an observed outcome shows its idle state. An open list re-reads after reconnect. The browser retires in-flight reads when their connection, selection or list request changes. Names, results and event bodies remain in memory and render as text.

The child uses the same `#/thread/<id>` route. `parentThreadId` drives the parent link. Archived children use the read-only history fallback. An explicit `canAcceptDirectInput: false` disables direct turn controls. An observed managed agent path also disables input when capability information is missing. Existing request objects retain their original thread and RPC request IDs.

Run `python3 -B tests/native/subagents.py /path/to/codex --browser` with the production build and an installed App Server 0.171.0. A local Responses fixture drives two native V1 spawns and a multi-target wait, then a V2 spawn using a fixture model catalog entry. It compares generated IDs across descendant pages, live delegation events, stored items and opened history. Production Chrome follows the list and stored operation links and verifies that the V2 child is view-only. Mocked Chrome covers reconnect and parent draft and scroll restoration at desktop and mobile widths. Authenticated providers and hosted deployment are outside this verification.

## Saved history and tool output

- `thread/resume.initialTurnsPage` and `thread/turns/list` request the newest 25 turns in descending order with `itemsView: "summary"`. The same page size applies when browsing archived threads and loading older turns.
- `thread/items/list` reads the visible turn in ascending order using its native `turnId`. It follows the native item cursors and requests `deferOutput: { commandExecution: true, mcpToolCall: true }`. The list restores the complete stored order, including intermediate messages. The latest visible turn has priority and at most two turn item lists run at once.
- The pinned App Server can omit nonempty successful command output and nonempty plain-text successful MCP results. Each omitted entry has `outputDeferred: true`. The browser opens a disclosure and sends `thread/items/read` with the native thread and turn IDs and one item ID. It reuses the returned item from memory. Failure output and structured results supplied by the list are expandable immediately.
- A confirmed method-not-found response changes the connection to full turn pages and upgrades any affected summary page on demand. Other read errors leave the affected turn or item available for explicit retry. A replacement connection probes the item API when it next needs it.

See [saved history verification](#saved-history-verification).

## Differential reconnect history

The displayed conversation stays in memory when reconnecting to the same destination and thread. Its latest saved Turn ID and reverse cursor are tracked separately from the cursor used to load older turns. Reconnect uses `thread/resume` with `excludeTurns: true` and a one-turn descending summary. When the terminal latest Turn ID matches and there are no unresolved turns, this is the only conversation history request. Sidebar and pending request restoration follow their existing paths.

New turns are read in ascending summary pages starting at the previous reverse cursor. The first result must match the saved Turn ID. The client follows continuation cursors, deduplicates by ID, and preserves newer live turns. Older incomplete targets are verified in descending summary pages through the oldest target. Changed summaries appear before Item details. Visible new turns use the existing lazy Item and output reads.

The Item anchor is the last continuously ordered and complete Item from a saved list. A summary or live notification never creates an anchor. The client reads only the suffix of an affected retained turn, using `{ type: "item", itemId }` as the exclusive cursor. A missing or rejected Item anchor restarts the affected turn's list. When legacy history lacks Item listing, the client locates the affected Turn with summaries and uses its inclusive cursor to fetch one full Turn. A missing or mismatched Turn boundary refreshes the latest page and removes history no longer shared with it. A missing reverse cursor can also require descending pages to find a known Turn ID.

Old execution controls and requests are retired with the connection. A saved body or a new completion replaces an earlier partial body. Deltas for a retained partial body are suspended until it can be replaced, because the protocol has no shared resume offset. A completion from the current connection wins over an older history reply. An active turn whose saved Items are still incomplete gets a targeted follow-up when it completes. A timeout or another disconnect keeps the latest checkpoint and draft available for retry. The UI retains existing nodes, opened outputs and the reading position. It follows new messages when the user was at the end when the connection dropped and stays there. Historical metadata requests are scoped to changed targets. Conversation history is never written to browser storage.

### Native reconnect verification

Run `python3 -B tests/native/reconnect_history.py /path/to/codex` with an installed 0.171.0 CLI. The fixture ran on Linux against the actual App Server with a local streaming Responses endpoint and separate loopback WebSockets. It verified the inclusive reverse Turn cursor and its ascending continuation for paginated and legacy histories. On a paginated thread, a live assistant delta arrived while the saved Item list contained only the prompt. An exclusive Item anchor read from the old socket returned the complete answer with the same Item ID on the new socket after completion. After `thread/revert`, a fresh socket received RPC code `-32600` for the removed Turn cursor and `-32602` for the removed Item anchor, and the latest page showed the retained Turn. Legacy history returned method-not-found for Item listing and returned exactly the selected full Turn when queried with its inclusive reverse cursor and a limit of one. Authenticated providers, remote devices and deployed proxies were outside this fixture.

## Native conversation forking

WebUI uses the source thread ID with `thread/fork` and requests `excludeTurns: true`. The pinned RPC also accepts an unstable rollout path, which takes precedence over the ID when supplied. WebUI uses only IDs. An ordinary fork creates a distinct persisted thread, subscribes the caller, and emits `thread/started`. The returned `forkedFromId` identifies the native source independently of spawned-subagent and attached-thread ancestry. The destination can be listed, read and resumed before its first new prompt. Paginated local forks can share a persisted history prefix through App Server storage. Legacy forks use the server's legacy history mechanism.

**Fork** works on the selected stored, idle conversation. WebUI checks the active list and reads the source before sending. Empty, ephemeral, archived, attached and subagent conversations are outside the UI eligibility scope. The action is unavailable during active turns, pending approvals or structured questions, pending thread operations, or unconfirmed prompt delivery.

**Fork** in a turn footer sends `lastTurnId`, which includes the selected completed, interrupted or failed turn and omits subsequent turns. The server also supports `beforeTurnId` for an exclusive turn boundary. A turn footer is available as soon as its native ID and terminal status are known, including plan-only, tool-ended and empty turns. Later execution, approvals and questions stay with the original thread. WebUI rechecks the connection, selected conversation and turn status on confirmation and after the source membership and metadata reads. It then checks the newest saved destination turn against the selected ID and loads that turn's ordered items before enabling input. Retry fetches the history of the acknowledged destination. Deferred tool output can be opened independently. Native history preserves what App Server supplies through that boundary, including applicable context absent from the rendered transcript.

The ordinary fork inherits the source's native project and cwd. The browser uses the returned destination assignment and respects subsequent project notifications. Pinning and read receipts remain independently server-managed. The pinned implementation can use the current server default provider when `modelProvider` is omitted, so WebUI sets it to the source provider from a fresh native read. Model, effort, mode, tier and permissions follow the server's ordinary fork configuration rules. The server restores applicable persisted permission and approval settings and can resolve model and reasoning defaults afresh. WebUI reads the effective destination settings and leaves the source draft and browser preferences under the source ID. The destination opens with its own draft and waits for an explicit prompt. Forking leaves workspace files as they are and provides no filesystem isolation or Git worktree.

Both Fork actions derive a name from the fresh source read using the same name, preview and **New thread** fallback as the conversation heading. The first generation adds `Fork: `. Each later generation replaces only the leading prefix with the next number, so forks from the same parent receive the same generation. After a successful fork response confirms the destination, WebUI sends one `thread/name/set` to that ID. Opening the destination and verifying its history proceed while the title saves. WebUI reports the title save status and sends no automatic mutation retries.

Forks are sent once per confirmation. A timeout, ambiguous error, malformed response or dropped connection can leave a persisted destination. An unknown outcome triggers a sidebar list refresh when connected and an endpoint-scoped warning the next time the source is forked. Review the list or use search before choosing **Fork again**. A recovered destination ID can be opened directly. If history is unavailable after creation, use **Retry conversation**. If a destination's project differs from the source, use **Move to Project** on the destination. A reported provider mismatch requires explicit navigation to the fork. WebUI preserves the reported destination in each of these cases. If the user has navigated elsewhere, the app leaves that selection in place and offers **Open fork**.

There is no atomic idle, project, provider or source-history revision precondition on `thread/fork`. A different client can change source state between the browser's reads and the mutation. A full fork uses the native history snapshot at execution. For historical forks the native cutoff uses a stable turn ID and a stale or in-progress boundary can fail. The browser has no cross-client lock. The destination check verifies the persisted turn ID and item loading.

See the [pinned fork handler](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server/src/request_processors/thread_processor.rs), [pinned native tests](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server/tests/suite/v2/thread_fork.rs), and [Vue behavior reference](https://github.com/naoto-aoki-fy/codex-webui/blob/7f43ec1b7a5382da24b92f94db00742fd8b0b994/docs/cross-provider-forks.md).

## Projects and workspace selection

| Capability | Native contract |
| --- | --- |
| Discovery | Project discovery reads SQLite where supported and falls back to `project/list`. **Recent activity** sorts by the newest non-archived member recency and places projects without such members last. **Manual order** uses ascending position. The client retains the returned order across pages. `project/read` fetches one record by ID. |
| Create and edit | `project/create` takes a name, a list of `{ path }` roots, optional string-valued metadata and a client-generated idempotency key. `project/update` independently accepts a name, a replacement roots array and a replacement metadata object. Identical names and roots across projects are allowed. The server rejects repeated roots resolving to the same location within a project. Editing roots leaves existing cwd values intact. |
| Ordering and delete | `project/move` inserts before `beforeProjectId` or appends with null. Moves are enabled after the manual list has loaded successfully and the ↑ / ↓ controls appear in expanded projects in Manual order. `project/delete` removes the project and clears its members’ assignments while preserving threads, history, sections and workspace files. The client uses explicit deletion confirmation. `project/changed` reports creation, updates including reorder, and deletion. |
| Assignment | `thread/metadata/update.projectId` takes an existing project ID or the empty string to clear. `thread/project/updated` reports the resulting ID or null. Assignment leaves the thread ID, cwd and section intact. The local server requires a stored rollout for reassignment. Archived stored threads can be reassigned. |
| Project-aware creation | `thread/start` accepts both `projectId` and `cwd` in one RPC. WebUI validates cwd first, checks the returned assignment, and opens the returned thread through normal navigation. An assignment mismatch leaves that thread accessible for recovery through **Move to Project** after the first turn is stored. A brand-new thread can be absent from native lists until its first turn is stored. The first Send can create the thread and submit the draft. **Create new thread** opens an empty thread with the draft ready for editing. |
| Listing and search | Project member lists and title searches use the persisted project ID across providers. The same filters are passed to `thread/list` for schemas that require API fallback. Omission queries all projects and null selects unassigned. Global message search keeps descending `updated_at` pagination because `thread/search` has no project filter in 0.171.0. |
| Directory selection | `fs/readDirectory` returns child names and directory flags. The picker constructs navigation paths using `initialize.platformFamily` and validates a selected path with `fs/getMetadata.isDirectory`. Both calls address the App Server’s local filesystem and use absolute paths. Server permissions and symlink resolution apply. Manual entry works when listing is unavailable and metadata validation is supported. |
| Initial directory | The picker offers project roots and the endpoint’s last acknowledged thread workspace. With neither available, it can ask `environment/info` for the reserved native `local` environment and use its reported file URI. If this is unavailable, the user enters an absolute path. The pinned API takes a known environment ID and provides no general environment list. The filesystem methods have no environment selector. |

Project discovery and project-thread pages fail independently of the ordinary thread list. The browser stores the project sort preference per connection destination and defaults to Recent activity when the saved value is missing or invalid. Changing the sort starts a new first-page request and discards superseded responses. The sidebar retains the displayed projects, their expanded state and loaded thread pages during the refresh, and restores focus to the selector if it had focus. Reconnects, notification refreshes and retries use the current sort. Unsupported project discovery shows a capability message and leaves existing thread management available. Writes are never replayed automatically. When a thread start cannot be confirmed, the client refreshes visible threads and asks the user to reconnect before starting another. Project reads and writes provide no compare-and-swap precondition. The editor checks for changed fields before submitting, with a race window between that check and update.

### New thread Composer

Open **New thread**, a project or working-directory link, or a direct `#/new` URL to open the Composer. The optional **Project** and required **Working directory** appear above the message. On narrow screens, working directory stays visible and **Thread settings** expands the project and directory browser controls. The provider picker sits to the left of the model picker below the message. The initial cwd comes from the link, the project’s first root, or the endpoint’s last working location, in that order. Choosing a directory in the browser or editing it manually keeps that path when the project changes. Provider starts with the browser’s last successful choice, including the choice marked **(default)** or **Server default**, and the Composer uses that provider’s catalog and saved model and reasoning effort. Unsaved text and settings are scoped to the tab, endpoint and link, including on reload. **Back** returns to the original conversation and its draft.

The first **Send** validates cwd with `fs/getMetadata` and calls `thread/start` once. After acknowledgment, WebUI saves the text under the returned native ID. It checks the directory, assignment, provider, explicit model and effort, and input availability before sending one `turn/start` with the returned execution configuration. The composer clears when the first message is submitted and can accept a new draft while acknowledgment is pending. A creation failure keeps the original input in **New thread**. A settings discrepancy or navigation during creation saves the first message in the created thread for an explicit send. A failed or unconfirmed first send uses the same recovery controls as an ordinary send.

Select the **Create new thread** check icon at the far left below the message field to open an empty thread with the selected settings and any draft text. In the new conversation, use the **+** menu for attachments or **Workspace files** search, and select **Send** when the draft is ready.

Mocked Chrome covers the entry links, responsive settings, original draft and running-turn isolation, reload and tab separation, correct RPC order and count, and navigation during creation. It also checks the leftmost **Create new thread** check icon on desktop and mobile, its tooltip and keyboard focus, one-click creation, draft carryover, and use of attachments and file search before sending. Unit tests cover directory precedence and manual paths, provider choices, draft transfer, returned settings, rejected and unconfirmed replies, and disconnects. Production Chrome against a disposable App Server 0.171.0 over loopback verified the first Send and empty creation with two local fixture providers, their advertised models and reasoning efforts, and real turn routing. Authenticated provider and remote deployment verification remain pending.

### SQLite thread lists

The ordinary, working-directory, archive, project member, pinned and title search views read `state_5.sqlite` on Linux, macOS and Windows. They share one SQL implementation and the historical metadata reader’s read-only connection. The helper resolves the SQLite directory from the endpoint setting, the command environment’s `CODEX_SQLITE_HOME`, or the home reported by `initialize`. All three OSes require a resolved absolute path on verified local storage. The helper uses native `command/exec` and requires Python with standard-library SQLite and App Server policy that permits reading the database outside the workspace sandbox. [Storage checks and verification](historical-response-metadata.md#execution-and-storage-access)

SQLite sidebar requests send `disableTimeout: true` and omit `timeoutMs`. The browser waits for the final reply without an execution or RPC response timer and stops waiting if the connection closes. The Python helper skips the 350-millisecond SQLite query deadline for list retrieval. Historical metadata queries retain that deadline. The SQLite busy timeout, page size and per-stream output caps still apply.

The initial thread list loads in the sidebar while the connection completes. If a conversation is selected, connection completion waits for its resume state. The sidebar shows list progress and offers a retry when loading fails. Reconnects discard results from earlier connections.

SQL implements the pinned 0.171.0 indexed list predicates across providers. It includes the interactive CLI, VS Code, Atlas and ChatGPT sources, excludes attached threads, and requires a nonempty preview for unarchived lists without a section filter. Archives and explicitly pinned rows may have empty previews. Title search is a case-sensitive literal substring match across the stored name, title and preview. Project membership uses `threads.project_id`. Project discovery includes empty projects and returns ordered roots from `project_roots`.

Thread requests return up to 40 rows, or five in Directories. The cursor carries the last sort value and ID, and the client carries the same filters and sort into the next request. Ordinary and archive pages default to descending millisecond update time, while title searches and project member pages default to descending millisecond creation time. Ordinary view controls also support ascending date order and SQLite title order. Pinned pages use ascending `section_position` and appear in their own section when it is available. SQLite display labels and title cursor keys use the first nonempty value from the stored name, stored title and `New thread`. Preview text is used only in the SQLite filters and is omitted from returned rows and cursors.

Directories enumerates every recorded `cwd` in batches of 40 using the last full path as the cursor. Each directory summary includes the maximum `updated_at_ms` of its threads that match the ordinary display rules, provider filter and built-in Pinned exclusion. Paths with no eligible threads have a null timestamp and remain visible. The sidebar uses the same directory order for display and for picking the first three groups to fetch, including when sorted by path. Recently updated uses the full aggregate independently of the sort inside each group.

Each group reads threads by exact cwd using binary path comparison and the same display filters. **Load threads** requests the first page of up to five rows for an unretrieved group, and **Show more threads** uses that group’s cursor for the next page. An empty first page marks the group as loaded. Sort changes, sidebar redisplay, lifecycle events and same-source reconnects keep unretrieved groups idle. A provider change re-enumerates the directory summaries and picks the first three again. Directory enumeration and thread page errors have separate retry controls. Unsupported SQLite directory schemas use the common native thread list grouped by exact cwd.

Sidebar rows use indexed display metadata. The helper reads `thread_read_receipts` in the same SQLite snapshot for rows with `thread_source` set to `NULL` or `user`. It returns saved receipts, including the thread-start sentinel and turn IDs, and uses `initial:<id>` for eligible rows with no saved receipt. Other rows remain visible without read actions. When the source column or receipt table is missing, App Server supplies the receipts. Active statuses and pending requests come from the existing loaded-thread synchronization and live notifications. Newer notifications take precedence over older page responses. Conversation opening, body search via `thread/search`, and writes continue through the native API. An explicit open checks a cached receipt or reads it with `thread/read` when unknown. The mutation uses the observed revision and is attempted once per open. Changing the selection or retiring the connection cancels work before the update is sent. A conflict or unconfirmed response triggers a fresh receipt read without resending the mutation. A manual Mark as unread remains in effect until the next explicit open. Mocked Chrome exercises explicit and restored selection paths, and unit tests exercise cancellation, history failures and receipt reconciliation. The SQLite list can show an indexed row whose rollout has disappeared. Conversation opening verifies availability through App Server.

An unsupported table or column enables the relevant native fallback for that connection. Missing Python or SQLite and locations that fail direct storage checks on macOS or Windows use the native list independently of rollout metadata availability. For missing receipt or display metadata, the client sends the IDs from the SQLite page and the list filters on each native `thread/list` request. It imports missing fields for matching rows and follows native cursors until it finds every requested ID or reaches the end. SQLite supplies the display order and the next sidebar cursor. Supported list paths make zero `thread/list`, `project/list` or `threadSection/list` requests while browsing. Reconnects recheck compatibility. An empty database returns empty lists. Denied commands, file replacement and temporary read failures on supported storage leave the affected list retryable.

The [native sidebar fixture](../tests/native/sidebar_lists.py) uses disposable App Server 0.171.0 over loopback with seeded index rows and existing placeholder rollouts. It compares the helper through `command/exec` with native indexed list results, including ordered IDs across equal-millisecond page boundaries, exact cwd, archive and attached-thread conditions, project membership, project order and roots, pin order, title matching and receipt revisions. Python fixtures also cover partial schemas, retryable read errors, read-only WAL use and empty databases. They verify that title search finds long Japanese previews without returning their text, that response size stays fixed as previews grow, and that title pagination handles empty and equal titles. Mocked Chrome checks initial Projects display, expansion, pagination, ID-based opening, stale notifications, reconnect and feature-specific fallback, including the list RPC counts. See [THREAD-07 in the roadmap](roadmap.md) for verification status.

## Model providers

- `modelProvider/list` accepts `{}` and returns `data`, `defaultProviderId`, and `canChangeDefault`. Each summary has `id`, `name`, `canEdit`, `baseUrl`, and tagged `settings`. WebUI projects identity, name, type, server-layer editability, a credential-free HTTP(S) origin if present, and a recognized `customGateway.auth.mode`. Paths, queries, fragments and other settings are discarded from the display projection. The schema has no dedicated communication specification field. The default can be absent from `data`. The write capability accounts for managed and higher-precedence layers.
- `modelProvider/default/set` accepts `{ providerId }` and returns `ConfigWriteResponse`. WebUI only uses `status` (`ok` or `okOverridden`) and rereads discovery for the effective result. An uncertain operation requires a fresh successful read before another write. Configuration payloads and filesystem paths from the response are excluded from diagnostics.
- `thread/start` accepts an optional `modelProvider`, a native model slug and `config.model_reasoning_effort` for a selected effort. Omitting the provider preserves native default routing. WebUI leaves `allowProviderModelFallback` unset. `thread/resume` uses the saved provider and omits a routing override. JSON-RPC `error.data.type` identifies `modelProviderNotConfigured`, `modelProviderPolicyConflict`, or `modelProviderMismatch`. WebUI uses native history reads for conversations whose execution is blocked.
- `thread/list.modelProviders: []` explicitly spans all providers. A singleton array filters before pagination. The read-only SQLite path applies the same filter to `threads.model_provider` and includes that native ID in sidebar rows. Message search spans all providers.

See the [pinned App Server documentation](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server/README.md) and [provider guide](model-providers.md).

### Phase 10 authentication and error evidence

- `account/read` sends `refreshToken: false` on demand. The account type and `requiresOpenaiAuth` describe the connection. Provider rows use only their own recognized gateway authentication mode. A configured method alone leaves authentication status unknown.
- The pinned `account/updated` notification carries nullable `authMode`, `planType` and `reason`. WebUI uses it as an invalidation signal and reads fresh Account and Rate limits data for open sections. The detail revisions reject older replies. Sparse rate notifications lack account identity and are ignored until a fresh rate-limit read succeeds after an account update. Closed sections read on expansion, and disconnect invalidates both values and in-flight reads.
- `error` and terminal turn snapshots can supply `codexErrorInfo`. WebUI recognizes `unauthorized`, usage, rate and session budget limits, and the HTTP connection and response stream variants that carry `httpStatusCode`. Statuses 401, 403 and 429 distinguish authentication failure, insufficient permissions and rate limiting. Other statuses in those variants indicate a communication failure. Unknown error info uses generic wording. The renderer and diagnostics exclude free-form turn error text and response bodies.
- Account notifications and expiration requiring a real account change have no authenticated fixture evidence. Turn failure strings alone cannot establish expiration. Login cancellation requires a WebUI-owned login attempt with an identifiable target and remains deferred.

## Composer and execution settings

- `model/list` supplies native picker IDs, model slugs, visibility, order, descriptions, the `isDefault` catalog marker, and reasoning and tier capabilities. The app follows `nextCursor` and omits hidden models. It stores the picker ID and sends the model slug. The catalog marker, browser preference and server configuration value are distinct. Per-provider server configuration reads and writes are deferred because `config/read` cannot retrieve only the relevant key and generic writes cannot safely verify the effective value per provider. When a thread reports a provider, discovery uses that provider. If a catalog cannot be loaded, the user can retry it. Automatic mode allows sending with the thread’s effective model and effort.
- Thread creation selections travel on `thread/start`. Automatic effort omits `config.model_reasoning_effort`. Selecting a listed effort sends its value explicitly, including the advertised default or `none`. To choose the catalog default model explicitly, select its catalog entry.
- Composer selections for an existing thread take effect on a subsequent `turn/start`. Automatic model and effort choices normally omit overrides and inherit the thread’s effective values. The Model default effort choice sends the advertised default. An explicit `none` is accepted only if advertised. If the model changes or a saved effort becomes incompatible, the composer uses the advertised model default when available. Native model, effort and collaboration mode overrides can become sticky for subsequent turns.
- `collaborationMode/list` advertises native presets, including `plan` and `default` when available. A selected mode uses `turn/start.collaborationMode` with the resolved model and effort, and `developer_instructions: null` to request the server’s built-in instructions. This native object takes precedence over the standalone model and effort fields. App Server generates Proposed plan items, and the browser renders them.
- The composer’s **Plan** label beside “+” uses the same selection as the menu check. It appears for inherited Plan mode and for a saved Plan selection while the model or mode catalog is being confirmed. Use the “+” menu to switch modes.
- An explicitly saved Plan stays selected during reload and reconnect. Send and the submission handler require current model and mode catalogs that resolve to `turn/start.collaborationMode.mode: "plan"`. Execution settings show why a saved Plan is blocked and let the user retry a failed model fetch, refetch an incompatible catalog, choose a compatible model when available, or switch to Automatic. Reconnecting refreshes collaboration modes. The browser retains Plan if the thread’s provider changes and resolves it using the current provider’s catalog.
- Fast requires the thread’s enabled `fast_mode` feature from `experimentalFeature/list` and the `priority` entry in that model’s provider-scoped `serviceTiers`. The composer sends the advertised tier ID in `serviceTierForTurn` and uses `"default"` for explicit Standard speed when Fast is available. Automatic omits the field and inherits the thread tier. Per-turn tier settings preserve the sticky thread tier. Catalog and feature metadata describe what the server advertises. Availability, performance and usage depend on the configured provider and account.
- `turn/steer` sends text or inline image input and the running turn’s `expectedTurnId`. With an explicit Plan selection, Steer requires a confirmed Plan for the live turn. The browser uses the acknowledged explicit mode for a turn it started and current server-reported thread settings when a turn has no acknowledged explicit mode in this connection. If the mode is Default or unknown, the composer reserves Plan for the next turn and keeps the draft and attachments through completion or interruption. The next Send requires a user action. The server rejects steering for an ended or superseded turn. A late rejection makes the submitted message available for recovery. An uncertain result requires history review. The browser never retries steering or converts it to a new turn.
- `item/tool/requestUserInput` uses the normal server-request correlation and resolution flow. The response maps each question ID to an `answers` array. Choices use the native option label. After choosing a standard option, the user can add **Additional details (optional)**. The client trims the details and appends a `user_note: ` entry when text remains. **None of the above** and free-text-only questions require text. Switching options keeps the entered text, and confidential questions mask it. The dialog has no protocol cancellation action. Asynchronous questions carried in agent-message items are a separate native mechanism and are outside this implementation.

For example, choosing **Yes** for question `environment` with the details “Test environment only” produces this result for the original server request ID.

```json
{
  "answers": {
    "environment": {
      "answers": ["Yes", "user_note: Test environment only"]
    }
  }
}
```

## Workspace browsing and image input

| Operation | Pinned native contract |
| --- | --- |
| `fs/readDirectory` | Takes an absolute `path` and returns immediate `entries` with child filenames and directory and regular-file flags. It has no pagination parameters. |
| `fs/getMetadata` | Takes an absolute `path` and returns directory, regular-file and symbolic-link flags and creation and modification times. It reports no file size. Filesystem errors have no portable errno field. |
| `fuzzyFileSearch` | Takes a `query`, absolute `roots`, and optional cancellation token represented by `cancellationToken: string \| null`. Results carry root, relative path, display filename, match type, score and optional match indices. The **Workspace files** dialog uses one-shot search scoped to conversation cwd. Composer input, including `@`, is ordinary draft text. |
| `turn/start`, `turn/steer` | Native image input is `{ type: "image", url: "data:image/png;base64,..." }`, with the equivalent JPEG data URL for JPEG. The same native input variant appears in persisted `userMessage.content`. The app leaves native image detail at its default. |

`fs/readFile` takes an absolute path and returns `dataBase64` for the whole file. The pinned API cannot preflight file size or bound the bytes read. `fs/writeFile` accepts an absolute path and base64 data without exclusive-create or conditional path guarantees. Both remain outside the generated application slice. The native `UserInput` union has no generic file attachment. General uploads become JSON-quoted path references in ordinary user text. [Workspace behavior and limits](workspace-and-attachments.md)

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
- A lost or invalid reply is an ambiguous outcome. The client has no native prompt idempotency key or lookup for an unacknowledged `turn/start`. The sent message stays available separately from the current draft. After the selected thread is refreshed, use **I reviewed the history** before another send. Users should similarly check server state before repeating an uncertain thread creation, interrupt or approval.
- Reconnect creates a new connection and resumes the selected thread. Loaded threads reported as waiting for approval or user input are also resumed. App Server 0.171.0 replays still-pending structured user-input requests from the live thread, as verified after disconnect and resume during a blocking Plan Mode question. The browser keeps no durable answer queue. A response has no separate RPC acknowledgment. Requests already resolved, canceled, or lost on server restart may no longer be available.
- An empty newly created thread may have no stored rollout and may disappear after restart. An acknowledgment can also arrive before execution begins. The Stop control waits for an active history turn or live execution evidence.
- Multiple clients can act independently. Local duplicate guards cover this page's outstanding actions and the locally saved unconfirmed-send marker. They do not provide cross-client atomicity. The pinned `turn/start` can add input when another client starts a turn concurrently. Explicit `turn/steer` has its own expected-turn guard.

## Recover a submitted message

Send and Steer clear the draft as soon as WebUI saves the outgoing text and uploaded file references for the selected connection and thread. The composer stays editable while the acknowledgment is pending. If browser storage cannot save the message, WebUI keeps the input and stops before making the turn request. A successful acknowledgment removes the saved outgoing message. It leaves any new text and attachments in the draft.

**Send unconfirmed** indicates a lost, timed-out or invalid reply. Reconnect or retry opening the thread to refresh its history, then select **I reviewed the history** when the conversation is idle. **Send failed** indicates an explicit RPC rejection. Use **Review stashed message** to inspect the outgoing text and attachments. **Restore to draft** restores directly into an empty composer. When the current draft has text or attachments, choose **Insert at top**, **Replace current draft and attachments**, or **Discard stashed message**. Insert adds a blank line between two bodies and places the submitted attachments first. If the merged attachments exceed a limit, remove or reselect attachments before sending. Cancel keeps both messages. Each recovery action leaves sending to a separate user action.


## Phase 3 verification

Vitest and mocked Chrome cover pagination and capability checks, per-thread and endpoint storage, settings selection, steering, structured questions, approval behavior and mobile layout. A disposable 0.171.0 App Server on loopback with a local Responses fixture exercised the native WebSocket protocol. It returned paginated catalogs and feature metadata, applied Plan Mode and model and effort overrides, sent the advertised Fast tier to the fixture, accepted steering, rejected stale steering, and replayed a pending blocking question after reconnect. A second subscribed client observed the question’s resolution. Authenticated provider behavior, real Fast eligibility and remote deployment acceptance remain pending.

Mocked Chrome verifies that the Plan label matches the menu check after switching modes, inheriting Plan from a thread and reconnecting with saved Plan while discovery is delayed or fails. At 320 px it verifies keyboard operation of the menu, that the label fits beside the “+” button and that Send submits the selected Plan.


## Phase 4 verification

Vitest covers native request shapes, metadata and receipt ordering, duplicate rows, pagination, stale responses and endpoint retirement. Mocked Chrome covers native management actions, archive restoration, search, running work and pending approvals, keyboard and mobile controls, clipboard links and Back/Forward under a repository path.

A disposable loopback App Server running Codex 0.171.0 with a local Responses fixture verified exact rename text, title and message search, message pagination across distinct and same-second creation times, native section discovery and ordering, archive filtering and read-only history, restore, unpin, receipt conflicts and cross-client notifications. A new native client confirmed restored pin membership and receipt persistence. The production build served under `/codex-webui-v2/` in Chrome also verified rename, native read receipts, pinning, archive, archived deep-link reload and restore through a loopback test proxy connected to that App Server. Authenticated provider, hosted Pages publication for Phase 4, production proxy and remote tailnet acceptance remain pending.


## Phase 5 verification

Vitest covers stale project snapshots, endpoint isolation, repeated cursors, independent membership and receipts, deletion reconciliation, uncertain mutations and Unix and Windows path construction. Mocked Chrome covers project management, directory navigation and failures, mobile and keyboard flows, assignment with pin and archive, title filtering and running-thread navigation.

Project sort verification passed type checking and the production build. Unit tests cover the default and invalid preference fallback, restoration per destination, pagination, superseded responses, retry and notification refreshes, and move guards. Mocked Chrome used distinct activity and manual orders to verify switching, focus and collapse preservation, reload and both move directions. Native verification of the new sort selector is pending.

A disposable Linux App Server 0.171.0 with a local Responses fixture verified paginated project reads, duplicate names and roots across projects, empty projects, metadata and root updates, ordering, native thread start with a project, membership notifications and reassignment of running and archived threads. The fixture also checked the initial local environment URI, Unicode directory paths, symlink metadata and directory listing errors. A fresh native connection confirmed that project deletion clears membership while retaining pinning, history, cwd and workspace files. The production build in Chrome exercised the native server through a loopback test proxy under a repository path. It verified the directory picker, project creation and editing, reorder, project-aware thread creation, cross-client assignment, reload, pinning, and safe project deletion. Native Windows, authenticated provider and remote deployment acceptance remain pending.

### SQLite thread list reception

Production Chrome requested the first 40 rows of a 45-thread SQLite fixture through a loopback WebSocket proxy to App Server 0.171.0. Each row had an empty name and title and a Japanese preview of the indicated length. The Chrome 3G-equivalent profile used 400 ms latency and 50,000 bytes/s in each direction, with a fresh browser context per run. Sizes count incoming WebSocket JSON payloads for the ordinary list command, including its base64 stdout and completion response.

| Preview characters per row | Previous payload | Updated payload | Previous 3G loads | Updated 3G loads |
| ---: | ---: | ---: | ---: | ---: |
| 1,000 | 325 KiB | 12 KiB | 3/3 | 3/3 |
| 2,000 | 638 KiB | 12 KiB | 0/3 | 3/3 |

The previous 2,000-character pages exceeded the browser's command deadline under throttling. Their payload sizes include frames received after the deadline. The updated build received the final list response frame about 1.14 seconds after the request under throttling. Both builds loaded both fixtures in the unrestricted control runs.

## Phase 6 verification

Vitest covers native request shape, terminal turn eligibility during later activity, destination history checks and retry, early notification reconciliation, timeout and malformed acknowledgment recovery, connection retirement, navigation ownership and source draft and composer preservation. Mocked Chrome covers keyboard access and focus restoration, desktop and mobile plan-only forking during execution, approval and user input, Projects, Back and Forward, reload and explicit recovery after an ambiguous operation.

A disposable Linux Codex 0.171.0 App Server with a loopback Responses fixture verified full and inclusive historical forks in paginated and legacy threads. It checked distinct IDs, `forkedFromId`, the creation notification, native project and cwd, provider selection, effective settings, source preservation and durable history through a fresh WebSocket client. A paginated fixture compared emitted user and assistant messages, command and file-change items, reasoning summaries and historical proposed plans to the source history. Source pin membership, read receipts and workspace files remained intact. Forking triggered zero model requests, and an explicit continuation sent the retained context to the fixture. A missing boundary and an unmaterialized source were rejected.

The local [active-source probe](../tests/native/historical_fork.py) held a third model request open on App Server 0.171.0. In both paginated and legacy history, a fork through the first turn retained its exact items and omitted the second and third turns. The original was still active after the fork and completed the third turn after the fixture released its response.

Production Chrome under `/codex-webui-v2/` exercised both forks against the local App Server, including reload, source navigation, original draft preservation, inherited project, and explicit continuation. Authenticated providers, native Windows and remote deployment acceptance remain pending.


## Phase 7A verification

Vitest covers filesystem and search result validation, platform paths, raster bytes and limits, unsupported URLs, and attachment ownership and removal. Mocked Chrome covers workspace navigation and permission failure, path copying and insertion, superseded Workspace files search results, literal `@` submission by keyboard, picker, drop and paste, pending-send edits, steering, endpoint and thread isolation, reload, mobile layout and safe native history rendering.

Run the credential-free Linux integration fixture with the installed Node runtime and the pinned CLI.

```sh
python3 tests/native/phase7.py /path/to/codex
npm run build
python3 tests/native/phase7.py /path/to/codex --browser
```

The fixture uses an isolated disposable workspace, two App Server processes and fresh loopback WebSockets, with a local Responses fixture. It verifies directory entries, symlink metadata, missing and permission-denied paths, exact text and binary read bytes, and native search. A sacrificial write verifies that the pinned operation follows a symlink and overwrites the target. The fixture verifies image-only PNG submission, steering with mixed text and JPEG, the actual image inputs delivered to the model fixture, and retained inline inputs after restart, full native fork and historical native fork. It also exercises two 2 MiB inline images on a single native WebSocket request. With `--browser`, production Chrome uses the built site and a test-only WebSocket relay to the same server. Chrome verified **Workspace files** search, quoted path insertion, inline image submission and native history after reload. Authenticated provider, native Windows and remote deployment acceptance remain pending for Phase 7. The connection-local historical fork verification limitation remains tracked under Phase 6.


## Command-assisted workspace contract

- `command/exec` takes a direct argument vector and a client-chosen process ID. The ID is scoped to its originating connection. The client installs output routing before sending the command and leaves sandbox and permission profile selection to the host configuration.
- `streamStdoutStderr` delivers base64 bytes as ordered per-stream `command/exec/outputDelta` notifications. The final result follows all deltas and carries an exit code with empty buffered stdout and stderr in this mode. Buffered mode exposes text and silently returns the capped text, so the browser uses streaming for byte-exact operations.
- Interactive scripts use `streamStdin` and flush a readiness message. Each `command/exec/write` carries base64 bytes, and a final write sets `closeStdin`. The write acknowledgment confirms the RPC, while a successful final command response and script receipt confirm the upload.
- The native cap applies separately to stdout and stderr. In 0.171.0, `capReached` can be true on exact equality. The browser sets the native cap one byte above its largest per-stream limit and enforces the independent stream limits locally. A cap, malformed frame, byte-count mismatch, bad checksum or nonzero exit prevents successful delivery. These scripts use timeouts of 4 to 25 seconds, with a one-second local response grace period. The fixture observed native exit code 124 on timeout.
- WebUI sends `command/exec` requests without a client-side concurrency limit and tracks each command individually until completion, cancellation or disconnect. Cancellation sends `command/exec/terminate` when connected. Native disconnect terminates processes on that connection. The client retires stream routing, pending RPCs and buffers without replaying transfers. The default RPC response deadline is 30 seconds, with SQLite sidebar commands opting out.

## Phase 7B verification

Run the standard TypeScript, unit, browser and build commands, the standard-library Python tests, and the pinned generator before checking the generated diff.

```sh
npm run typecheck
npm test
npm run test:browser
npm run build
python3 -B -m unittest discover -s tests/python
npm run protocol:generate -- /absolute/path/to/codex
python3 -B tests/native/phase7b.py /absolute/path/to/codex --browser
git diff --check
```

The native fixture uses disposable Linux App Server 0.171.0 processes, explicitly scoped workspace-write and read-only policies, a temporary attachment directory, and a loopback Responses fixture. Choose `--fixture-parent` if the default parent has unsuitable ownership or permissions. The development sandbox used a private mode-`0700` tmpfs for the nested bubblewrap runtime, without changing the testing host's runtime or installed tools. The fixture checks binary stdin and stdout, exact-limit and truncated streams, timeout, termination, connection-scoped IDs, disconnect, read-only and OS permission errors, bounded ranges, symlink rejection, 10 MiB round-trip integrity, and absence of model requests during standalone file operations. It also checks the path in actual model input, a Codex tool reading that path, and native retention across restart and fork. The browser option exercises the production build against the same native RPCs over a loopback test relay.

Authenticated-provider, remote deployment, and native Windows acceptance remain pending. General file steering is unavailable until its execution access and retention are verified.

## Phase 8A historical response metadata

- `initialize` supplies the Codex home and platform. Metadata-only `thread/read` supplies the current rollout path, history mode and owner. `thread/turns/list` remains authoritative for the visible turn and item identities.
- Item lifecycle times `startedAtMs` and `completedAtMs` are Unix milliseconds. The turn's `startedAt` and `completedAt` use seconds and describe a turn-wide interval. Migrated legacy completion times can be derived from rollout record timestamps and lack an exact item start.
- The dedicated metadata command uses streaming `command/exec` with `sandboxPolicy: { type: "dangerFullAccess" }`. The pinned server checks managed policy and rejects requests combining a sandbox policy with a permission profile. Workspace calls continue to omit both arguments.
- `model/rerouted` suppresses conflicting model attribution for that turn during the connection. `thread/reverted` retires stale visible history and metadata and uses native reads to resynchronize. The client issues no revert mutation.

See [storage, evidence rules and native verification](historical-response-metadata.md).

## Saved history verification

Vitest covers native ID reconciliation and the precedence of live lifecycle updates. Mocked Chrome checks body-first loading, paged item order, the two-turn concurrency limit, mobile scroll anchoring, archived reads, method-not-found fallback, explicit retries after a disconnect or timeout, and fork eligibility and destination verification. The tests also verify that reopening a fetched disclosure reuses its result.

A disposable Linux App Server 0.171.0 persisted one turn from local Responses and stdio MCP fixtures. The turn contained intermediate user and assistant messages, long successful command output, successful MCP text, a failed command, a failed MCP call and a structured MCP result. A fresh server returned the same item order as full history. The visible summary and deferred item pages omitted the eligible output. Chrome opened inline results without extra reads and requested each opened deferred item once.

The production builds from baseline `12cd05a` and the turn-footer implementation opened the same saved thread in fresh local Chrome sessions. The loopback WebSocket relay applied a 3G-equivalent profile of 400 ms round-trip latency and 50,000 bytes/s in each direction. Time runs from navigation start to the first visible assistant paragraph. The test measures item loading completion when the DOM contains the fixture’s entire saved item sequence in order. Byte counts sum incoming WebSocket JSON payloads through that point, including setup traffic and excluding click-triggered reads.

| Run | First response, baseline | First response, updated | Visible turn, baseline | Visible turn, updated | Received bytes, baseline | Received bytes, updated |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 4,985 ms | 2,076 ms | 4,985 ms | 3,531 ms | 152,450 | 59,119 |
| 2 | 4,903 ms | 2,047 ms | 4,904 ms | 3,502 ms | 152,558 | 59,119 |
| 3 | 4,860 ms | 1,990 ms | 4,860 ms | 3,442 ms | 152,558 | 59,119 |
| Median | 4,903 ms | 2,047 ms | 4,904 ms | 3,502 ms | 152,558 | 59,119 |

The median first response was 58% sooner and the median transfer through item loading was 61% smaller. These measurements use a local fixture and simulated transport.

Run the same fixture with the pinned executable and a production build from the baseline revision.

```sh
npm run build
python3 -B tests/native/deferred_history.py --codex /path/to/codex --baseline /path/to/baseline/dist
```

## Run configuration and context

Thread actions show the sandbox type, approval policy and active permission profile from the thread start or resume response and `thread/settings/updated`. The overview displays reported fields without fetching configuration. Token usage comes from `thread/tokenUsage/updated` and shows the raw recent and cumulative breakdowns and the reported context limit. Historical response metadata continues to use its existing source.

`thread/compact/start` acknowledges submission with an empty result. The browser waits for the canonical `contextCompaction` item completion to report success. The pinned server does not send the deprecated `thread/compacted` event to v2 clients. A failed or unconfirmed operation is never resent. Reconnect resumes the thread through the existing synchronization path.

## Connection detail reads

Account, Rate limits, Memory and Remote Control are fetched when their sections are opened or refreshed. Account uses `refreshToken: false`. Rate limits show backend-reported usage and reset times for each reported window and merge sparse notifications by limit ID. A notification supersedes a pending read in the same section. Memory reports the pinned readiness result and consolidated-thread count. Registered-client pages require the server-provided environment ID from a connected Remote Control status and a separate user action to open the list or load another page.

All four sections are scoped to the current connection. Account and usage values stay in memory. An unsupported method, a failed read and an empty result have distinct displays. Initial connection, conversation resume and history pagination make no detail reads.

## Thread goals

Selecting a thread and restoring the selection after reconnect each fetch `thread/goal/get` for the selected native thread ID. History displays as soon as it is available, independently of the Goal response. One line beneath the timeline shows the status and the start of the objective, with line breaks collapsed and text clipped with an ellipsis as needed. It is hidden for an unset Goal or a failed or unsupported read. Updates and clears arrive through native notifications and supersede older replies. The client discards replies from a previous selection or connection.

When a resume is needed, WebUI submits it before the Goal read because App Server serializes both requests by thread ID. Turn and item history reads can proceed concurrently. [Pinned App Server request scopes](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server-protocol/src/protocol/common.rs)

The Goal line opens **Thread goal**, which uses the retrieved Goal. **Refresh goal** explicitly retrieves it again. Goal writes require a synchronized, writable conversation. Every explicit set, pause, resume and confirmed clear includes `origin: "user"`. An omitted budget keeps the existing value. Explicit `null` removes the limit, and a positive integer sets it. An active goal can start native work as soon as App Server applies the change. After an unconfirmed write, use **Refresh goal** before attempting another write. The background read on reconnect can refresh the line while the write remains guarded.

### Saved Goal texts

**Thread goal** is also available from Thread actions and the composer’s “+” menu. From top to bottom it shows goal status and refresh, **Saved Goal text (optional)**, **Objective**, **Token budget (optional)**, goal actions and **Manage saved texts**. The picker starts at **Choose a saved text…** even when an existing goal supplies the Objective and budget. Opening the dialog requests the saved-text list. You can type into Objective while the list loads or after a list error.

Choose a saved text to copy it into Objective and keep the current budget. If the copy would replace a different unsaved Objective, canceling the confirmation restores the previous selection and keeps your draft. Typing in Objective clears the picker selection. Read errors and texts outside the supported range are reported beside the picker and leave the Objective and budget in place. WebUI ignores a pending copy after another choice, an Objective edit, a thread switch or reopening the dialog.

**Set goal** applies the displayed Objective and budget and keeps the dialog open. **Set goal & Close** closes it after App Server acknowledges the change. **Close**, Escape and **Set goal & Close** ask before discarding an unsaved file edit, including when **Manage saved texts** is collapsed. For **Set goal & Close**, canceling the prompt keeps both drafts and sends zero goal writes. A failed application keeps both drafts in the dialog.

In **Connection Settings → History & Attachments**, leave the Goal text directory blank to use `${HOME}/.local/share/codex-goals/` on App Server. The fixed helper resolves `HOME` in its server execution environment. An absolute Linux directory can be saved per WebSocket destination. The directory is created on the first new save. The picker and file manager list regular lowercase `.md` files directly in that directory in filename order.

In **Manage saved texts**, **Save Objective as new text** writes a separate UTF-8 Markdown file. **Saved text** loads a file into the management editor. **Save text changes** writes that editor, and **Delete text…** confirms the filename before deleting it. **Reload saved texts** refreshes both lists and rereads the file selected in the management editor so you can review external changes. Collapsing the section preserves its draft. File management leaves the Objective and budget in place, and selection and management send zero goal writes. Threads retain their applied objectives after a file is edited or deleted. Saving and applying support nonblank text of at most 4,000 Unicode characters. The library opens files up to 256 KiB so externally edited text can be reviewed and shortened.

The library runs a bundled Python 3 helper on Linux via `command/exec`, using App Server's configured permissions. Those permissions and the execution user's filesystem permissions must allow access to the chosen directory. Create and update send Markdown through `command/exec/write` on standard input, keeping the text out of the process arguments. The helper rejects path components in file names and refuses symbolic links in the directory path or at the target. Creation uses a hard link to publish without overwriting an existing name. Updates use a same-directory temporary file and atomic replacement. Update and delete compare a revision derived from the file's identity, metadata and bytes just before the operation. Helper writes are serialized using a directory lock. External writers do not take that lock, so an external change concurrent with the final filesystem operation can still race.

Permission errors and conflicts leave the draft in the editor. If a file write is unconfirmed, use **Reconnect** in **Manage saved texts** if needed, then explicitly use **Reload saved texts** to check whether the target exists and read its current contents before another file write. WebUI never replays the write on reconnect. Reconnecting with the same dialog open preserves the goal fields and file draft. After an unconfirmed goal write, use **Refresh goal** before trying again.

The Python suite exercises the helper against real files. `python3 tests/native/goal_texts.py /path/to/codex --os-permissions` passed the same file checks and an OS permission denial via installed App Server 0.171.0 over loopback, using a disposable fixture with a full-access server profile. The workspace-write fixture stopped at nested Bubblewrap socket-directory setup before starting Python in this runner. Restricted-profile and remote deployment verification remain pending.

For the integrated dialog, type checking, 285 unit tests, 204 mocked Chrome tests, three Python helper tests and the production build passed. Mocked Chrome verifies both entry points, the initial form, manual input during a delayed or failed list request, copy and revision with budget preservation, replacement cancellation, and late responses after reselection, typing, reopening and thread switching. It covers keyboard-only selection, revision and application at 320 px. File tests cover per-connection directories, creation, editing, deletion, conflict and permission feedback, discard confirmation, and explicit verification without replay after reconnect. Browser assertions check zero goal writes for selection and management and exactly one write for explicit application.

## Inline code review

`review/start` receives the selected native thread ID, an inline delivery mode and one of four native review targets. Review requires an idle, writable thread. The returned thread ID must match the requested thread. The returned turn and live review items join the ordinary timeline. In 0.171.0 the review acknowledgment and entry item use the outer review ID. The `turn/started` event identifies the active delegate and links it through `rootTurnId`. Stop waits for that active ID and sends it with `turn/interrupt`. The terminal event on the outer review also settles the delegate in the UI. The browser does not generate diffs or query branches. An unconfirmed start is guarded until reconnect and thread synchronization.


## Phase 9 verification

Run `python tests/native/phase9.py /path/to/codex` with Codex CLI 0.171.0. The fixture runs an isolated App Server and a local model endpoint over loopback. It verifies effective thread configuration, provider discovery, the signed-out account response, authentication-required rate limits, memory readiness, disabled Remote Control, usage and canonical compaction completion. It also checks native goal creation, budget set, omission and removal, pause, resume and clear, plus review acknowledgment, delegated turn identity on resume, native interruption, and successful completion with assistant output.

Type checking, 305 unit tests, 222 mocked Chrome tests and the production build passed for the Goal and Plan displays. Mocked Chrome verifies one Goal read on selection and reconnect, with no additional Goal read when paging history or opening the dialog. Other Phase 9 details still load on demand. The tests cover history rendering during a delayed Goal read, discarded replies after a thread switch, active, paused and completed status, notifications, empty and unavailable Goals, stable scrolling while reading earlier messages, and truncation and keyboard focus restoration at 320 px. They also cover explicit registered-client paging, sanitized provider display, mobile goals and compaction, native review request and interruption shapes, and archived or read-only controls. Native verification of the Goal line, authenticated account and rate-limit success, a registered native remote environment and remote deployment acceptance remain pending.

## Phase 9B tool browsing and background processes

Opening Thread actions or Tools adds no RPCs. Background Processes, MCP, Skills, Plugins and Apps each load on their first expansion for the selected thread. Connection Settings loads Provider capabilities only on explicit expansion. Startup and resume check Skills when the active draft already has saved selections. Opening older history adds no catalog requests.

| Surface | Pinned contract |
| --- | --- |
| Background Processes | The native list uses the selected `threadId` and opaque cursor. Rows show the reported command, working directory and process ID. OS PID, CPU percentage and resident memory are optional. The pinned Linux fixture reported null for those system metrics. After confirmation, Stop sends the exact `threadId` and `processId` once. The open list is refreshed after the reply, including when `terminated` is false. A closed list is invalidated and refreshes on its next expansion. A false reply displays “Could not confirm termination.” A process can disappear from the list after natural exit while its session ID still accepts termination. The list reflects manual refreshes and the post-stop read. |
| MCP | The paged overview sends `threadId` and `detail: "toolsAndAuthOnly"`. Runtime connection and authentication have separate fields. Expanding a registration sends `detail: "full"`, `threadId`, `serverName` and its reported `environmentId`, with null for a thread-wide registration. The browser uses the matching registration and projects the names and descriptions of tools, resources and templates. Tool discovery failure, a successful empty tool inventory and unknown connection state have separate displays. |
| Skills | `skills/list` receives `cwds: [cwd]` for thread tools and the composer, or `cwds: []` for Connection Settings. The server resolves the empty array to the session working directory and reports directories in the response. Details reuse its skill metadata. Directory exploration can return errors alongside usable rows. |
| Plugins | `plugin/installed` receives the cwd in `cwds`. A detail read sends the native Plugin name with exactly one of `marketplacePath` or `remoteMarketplaceName`, according to the returned marketplace. Results are checked against the requested identity. |
| Apps | `app/list` receives the selected `threadId` and opaque cursor. Enabled configuration and accessibility are independent booleans. App descriptions and owning Plugin names are already in the page. An unscoped `app/list/updated` invalidates cached pages. App Server can broadcast an unscoped preview just before a scoped reply. A matching scoped page satisfies that invalidation. A conflicting preview can trigger one scoped re-read of the open section without applying the broadcast data. A second conflict discards the reply and leaves manual refresh available. |
| Provider capabilities | `modelProvider/capabilities/read` takes an empty params object and reports `imageGeneration` and `webSearch` for the effective provider. Connection Settings displays one set. The [Provider guide](model-providers.md#connection-level-capabilities) describes its scope. |

A confirmed `config/mcpServer/reload` in Connection Settings sends one parameterless request. Reload applies across loaded threads. Success and errors invalidate cached MCP lists and per-registration details. If the reload could not be confirmed, refresh the MCP list in a thread before trying again. Reconnect never resends a stop or reload. A new connection requires a fresh process list before enabling Stop.

MCP startup notifications update rows by thread, name and registration environment. An unscoped startup notification invalidates the MCP cache. Notifications only request fresh lists for visible sections. Changing the connection or selected thread retires pending pages and details. Cwd changes also retire the affected catalog reads. List updates supersede pending details, and failed page additions retain displayed rows. A repeated cursor stops pagination until refresh. The client retains display fields in memory and renders them as DOM text. Command text and RPC payloads stay out of diagnostics and storage. External icons, installation URLs, and opaque MCP metadata are excluded from the display data.

### Phase 9B verification

Run type checking, Vitest, mocked Chrome, the production build, and the loopback fixture with an installed Codex CLI 0.171.0.

```sh
npm run typecheck
npm test
npm run test:browser
npm run build
python3 -B tests/native/phase9b.py /absolute/path/to/codex
```

Unit and mocked Chrome verify lazy fetch counts, startup and history silence, cursor loops and failures, stale responses, same-name MCP registrations and Plugins, partial Skill results, Apps notifications and independent enabled/accessibility flags. Chrome checks a naturally exited process, disconnection during stop or reload, and reconnect without replay.

The native fixture uses a disposable Linux App Server, a local Responses endpoint, two fixture background terminals, local stdio MCP registrations, a repo Skill and a local marketplace. It checks terminal pagination, successful termination, natural exit, a false result for an absent process ID, and post-operation lists. It verifies scoped MCP inventory and list changes on two loaded threads after a successful reload. It also verifies cwd-scoped Skills and installed Plugins, the local Plugin detail, the signed-out Apps response and Provider flags for two effective provider configurations. Authenticated Apps rows and pagination, remote MCP registrations, remote Plugin details, native OS metrics and deployment acceptance remain pending.

### Skill settings and prompt inputs

`skills/config/write` takes the selected skill's native `path` and the desired boolean `enabled`. For each user action, WebUI sends one request and verifies the boolean `effectiveEnabled` against the requested value. It fetches the current lists with `forceReload: true` after the reply, including when confirmation is missing or unclear. Changes require a fresh list, and the list remains usable on servers that lack the write method. `skills/changed` invalidates pending list responses and reloads requested scopes. A connection or thread change retires that scope’s requests.

`turn/start` and `turn/steer` receive `{ type: "skill", name, path }` for each selected skill. Skill-only input is valid. Text, inline images and path references use the same input rules as other drafts. A submission detaches the selected paths with its other draft inputs. A failed or unconfirmed submission can restore, insert or replace those selections. Insert deduplicates by native path. The editable and stashed drafts are scoped by connection and thread, and old records have zero skills. After restoration or reconnection, WebUI checks the current thread’s list and holds submission until all selected paths are available and enabled. The client submits once per explicit Send or Steer action.

Unit and mocked Chrome cover both cwd scopes, partial lists, same-name paths, duplicate activation, notification and reply ordering, stale results, keyboard selection at 390 px, Send and Steer inputs, and reload and recovery without replay. Run the isolated Linux verification with a built site and Codex CLI 0.171.0.

```sh
python3 -B tests/native/skills.py /absolute/path/to/codex --browser
```

Production Chrome verified both settings changes on one of two same-name rows before opening a thread, then created a thread and sent the other skill by exact path. The loopback model received the selected skill’s instructions. Chrome also restored a new skill draft after reloading the stored thread. A fresh App Server process retained the saved disabled setting. App Server 0.171.0 reports no rollout when a new connection tries to resume a thread before its first message is stored.

## Phase 9C browser notifications and connection diagnostics

Phase 9C adds no startup RPCs. A hidden tab can send desktop notifications for validated live `turn/completed` events (completed, failed or interrupted) and newly registered command approvals, file-change approvals and questions. Immediately before delivery, the tab compares the event’s `threadId` with its current selection. A visible tab or a tab with no selected thread stays silent. Each hidden tab makes its own decision, including when several tabs have selected the same thread. Turn updates, request registration and deduplication still run for all threads. Selecting a thread later does not replay delivery. App Server sends pending requests after the `thread/resume` response without a replay marker. While a resumed thread remains in the corresponding waiting state, WebUI suppresses browser notifications for that request type and registers the requests for normal in-page use. [Pinned thread resume implementation](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server/src/request_processors/thread_lifecycle.rs)

The WebSocket scheme and method reflect the current socket after negotiation and any fallback. The method can be `codex-json`, `codex-zstd-stream-v1`, or JSON without a subprotocol. **Latest RPC response time** is the elapsed monotonic time from issuing a request to matching its success or error envelope. It includes server processing time as well as transport and browser processing. The latest accepted response by arrival order replaces the previous value after envelope and native result validation. Notifications, server requests, malformed responses and responses that are no longer pending or past their deadline leave it unchanged. Disconnect clears the value.

WebUI retains only the numeric version from the leading originator and build-version token in the validated `initialize` user agent. Expanding diagnostics and copying diagnostics send no requests. The explicit **Check runtime environment** action shares the file operation probe on the current connection. The existing `command/exec` process reports the Python version, the SQLite library version used by Python, and zstd CLI presence in `/usr/bin`, `/bin` and `/usr/local/bin`, the same locations searched by the history reader. SQLite and zstd results are independent of the file capability flags. The zstd CLI check does not launch the executable. Retrieving its version would require separate execution and output validation. Browser transport compression is confirmed independently from the socket. [Pinned user-agent format](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/login/src/auth/default_client.rs)

The copy contains the connection status, confirmed scheme and method, latest measured RPC duration and verified runtime fields. No process output, endpoint, raw user agent or account data is copied.

Vitest and mocked Chrome cover RPC matching and retirement, compression fallback, permission timing, hidden-page delivery, duplicate and restored requests, destination switching, probe reuse and clipboard behavior. Mocked Chrome checks both selected and unselected threads for each notification type, immediate retargeting on selection, in-page access to previously received requests, silence with an empty selection and independent delivery across tabs. Chrome also checks RPC history before expanding diagnostics and after copying. Python script tests verify the probe with and without SQLite and zstd.

Chrome also ran the production build against a disposable App Server 0.171.0 through the loopback test relay. It verified the startup handshake, explicit workspace probe, diagnostic values and manual copy. A local model fixture elicited a blocking Plan Mode question. The native replay appeared only in the pending question queue, and the subsequent live completion reached a mocked browser Notification API. Real OS notification delivery, authenticated services and deployed environments remain unverified for Phase 9C.
