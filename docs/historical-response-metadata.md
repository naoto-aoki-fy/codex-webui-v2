# Historical response metadata

Phase 8A implements [CAP-003](product-requirements.md#cap-003--historical-response-metadata). Items show their own recorded times. The turn footer shows **Turn model**, **Effort**, **Inherited** for verified fork evidence, and **Fork** when available. These elements share a row when space permits. Per-response model and effort details open below the row. Use **Refresh historical metadata** to reread the selected conversation after an external change.

## Evidence and attribution

User posts show submission time. Assistant responses and Proposed plans show completion time next to **Copy** when space permits. The Proposed plan can be copied while it is still generating. Operations, including inference summaries and tool calls, show **Started** while running and **Completed** once their completion time is available. Expand an operation group to see its individual times. Each timestamp initially shows the full date and time through seconds in the browser's preferred locale and the device's timezone, for example, `2026年12月1日 14:23:07` in Japanese. Select a time to see milliseconds and the timezone. Unknown timestamps remain blank, and the progress checklist has no per-step timestamps.

Live notifications supply item lifecycle times keyed by thread, turn and item ID. Saved history uses the native item's or saved entry's `startedAtMs` and `completedAtMs`, in Unix milliseconds. The reader can also recover user and assistant times from exact `item_completed` records by source owner, turn ID, item ID and type. Migration in 0.171.0 can synthesize assistant completion from a legacy rollout line timestamp while leaving the start unset. The UI withholds those approximations.

### Collaboration mode on user posts

When App Server acknowledges a `turn/start` that explicitly sends `collaborationMode.mode: "plan"`, **Plan** appears next to the user post's timestamp. The acknowledged native turn ID ties the marker to the post. Later changes to the composer affect future sends. The acknowledged mode lives only in memory. Browser history storage and the App Server API are unchanged.

The rollout reader compares `task_started.collaboration_mode_kind` with `turn_context.collaboration_mode.mode` for the same turn. It uses either explicit value alone, accepts agreement, and reports **Record inconsistency** when explicit values disagree or cannot be interpreted as a supported mode. A verified start event can establish **Plan** before the execution context or response exists. A recorded **Default** or inconsistency removes the provisional **Plan** marker for that turn, even if later reads lack mode evidence. A subsequent verified Plan can supply the marker directly. On reload, the rollout supplies the evidence again.

A successful read replaces mode evidence for the turns it covered. If that read returns no mode, the display uses an acknowledged Plan while its provisional evidence is still valid. Pending reads, failed reads, and reads for other turns preserve the last verified value.

On reconnect to the same WebSocket address, a different Codex home or server OS invalidates the retained mode evidence as soon as App Server identifies the new source. After history reconciliation, WebUI refreshes metadata for the retained turns, prioritizing the visible page. Reconnects with the same source read metadata for changed turns.

| Execution mode | Under each user post | End of turn |
| --- | --- | --- |
| Plan, including an acknowledged Plan awaiting history | **Plan** | No display |
| Recorded Default | No display | No display |
| No record | No display | `Default / Plan: No Record` |
| Record inconsistency | No display | `Default / Plan: Record inconsistency` |

The Plan badge also appears under supplementary posts and posts without timestamps. An end-of-turn notice appears below the items and footer details, above the turn status heading. It appears once per turn containing one or more user posts.

### Model and effort

The historical footer takes model and effort from validated `turn_context` records within the turn's execution history. This also covers turns containing only a Proposed plan or operations. For paginated history, response attribution requires an exact assistant item and execution context before its completion. If multiple contexts can account for the same response, the corresponding field shows **conflicting evidence**. Legacy replay can synthesize item IDs, so the reader supplies a per-response fallback only when both the rollout and the full native turn contain exactly one assistant response. [Original behavior reference](https://github.com/naoto-aoki-fy/codex-webui/blob/7f43ec1b7a5382da24b92f94db00742fd8b0b994/docs/turn-generation-metadata.md)

**Model and effort by response** appears when at least one response differs from the turn footer in either field. An absent field and an explicitly **unavailable** field count as the same display. Recorded `null` effort shows **unspecified**, explicit `none` shows **none**, and **conflicting evidence** is a separate value. When the footer and all responses show the same model and unavailable effort, the footer alone provides that information. A footer showing **high** with an **unavailable** response effort also shows the breakdown.

A model label identifies the slug Codex recorded in the execution context. Provider-side execution identity can differ. A reroute received on the live connection suppresses the recorded model for the affected turn while retaining supported effort and timestamps. The pinned rollout policy omits transient reroute events, so historical recovery after reconnect can only describe the remaining durable execution context. The composer, current thread settings, model catalog and requested preferences supply no historical values. [Pinned rollout policy](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/rollout/src/policy.rs)

## Execution and storage access

The Linux, macOS and Windows readers run through the existing streaming `command/exec` RPC with `sandboxPolicy: { type: "dangerFullAccess" }`. The metadata reader and the SQLite thread-list reader use this override for fixed Python source bundled by Vite. It gives the process access to Codex history outside ordinary workspace restrictions as the App Server's OS user. It uses no permission profile argument or elevated privileges. Phase 7B callers continue to inherit the configured policy. A server rejection leaves native timestamps available and reports the failure without retrying under another policy. [Pinned command execution handler](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server/src/request_processors/command_exec_processor.rs)

**Connection Settings** accepts an optional **SQLite history directory on App Server** scoped to the endpoint. Enter a normalized Unix absolute path or a Windows drive path such as `D:\Codex Data\履歴`. The setting can be saved while editing another destination. After initialization, WebUI checks it against the connected server’s OS. The helper uses the saved directory first, then the absolute `CODEX_SQLITE_HOME` visible to its process, then `initialize.codexHome`. Use the endpoint setting when the effective directory comes from host configuration unavailable to standalone commands. WebUI sends no additional `config/read` requests. Rollout files always come from the Codex home reported by `initialize`.

The fixed helper requires Python 3.8 or newer. Linux and macOS use `python3 -I`. Windows verifies `python.exe`, `py.exe -3` or `python3.exe` once per connection. The SQLite sidebar and metadata recovery share the verified interpreter’s absolute path and launch it directly for cancellation. Windows streams the fixed source and UTF-8 arguments through native command stdin to fit the OS command-line limit. SQLite 3.22 or newer via Python’s standard-library `sqlite3` module enables live WAL and the indexes. The host’s zstd CLI enables compressed history.

Metadata-only `thread/read` supplies the logical ID, selected path, history mode and fork parent. The reader checks the canonical filename and session header, or the session identity for old noncanonical legacy names. It verifies the regular file and confines reads to the native session date directories and flat archive directory under Codex home. Exact physical ancestor lookup uses the state database when it can verify the path, then bounded enumeration of those managed directories. The reader returns requested metadata, a snapshot fingerprint and bounded status information. Raw records, text, attachments and tool output stay on the server.

### Paginated SQLite history

`state_5.sqlite` supplies the `threads.id`, `rollout_path` and `history_mode` mapping. The selected path can change after an external revert while the thread ID stays stable. `thread_history_1.sqlite` is a projection keyed by physical rollout ID in `thread_turns`, `thread_items` and `thread_history_projection_state`. `thread_turns` supplies turn start and end offsets and ordinals. The next position in projection state is an exclusive byte offset and ordinal. SQLite item lifecycle columns describe item start and completion. Its generic item creation column can reflect storage time. WebUI recovers missing times from verified lifecycle records and uses native history for visibility and item membership. [Pinned history projection](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/thread-store/src/local/thread_history.rs)

Each helper run that needs SQLite resolves the selected directory with `Path.resolve(strict=True)`. Directory symlinks and Windows junctions work when the resolved target passes local storage and permission checks. SQLite opens the fixed database filename under that resolved absolute path as a `mode=ro` URI on all three OSes. The shared reader uses query-only read transactions, untrusted schemas, disabled extension loading, parameterized queries and bounded results. [Python path resolution](https://docs.python.org/3.13/library/pathlib.html#pathlib.Path.resolve)

On Linux, the final SQLite directory must be owned by root or the App Server user and must not be writable by group or others. The database, WAL, shared-memory and rollback-journal files must be regular files owned by the App Server user without group or other write permission. Ancestors, including `/`, can have any owner if they are not writable by group or others. A group- or other-writable ancestor is allowed only when root owns it and the sticky bit is set. Owners of accepted ancestors are trusted and can later change their directory's permissions. The helper matches the opened target directory's `mnt_id` to the mount table and allows ext2, ext3, ext4, XFS, Btrfs, ZFS, F2FS, bcachefs, tmpfs, ramfs and OverlayFS. [Linux mount and FD information](https://docs.kernel.org/5.15/filesystems/proc.html#proc-pid-fdinfo-fd-information-about-opened-file)

macOS checks local mount flags, owners, mode bits and ACLs along the resolved path. Windows rejects directly specified UNC paths, mapped network drives and substituted drives before resolution, then verifies the resolved local drive and ACLs. Windows keeps handles to the verified paths open while allowing the SQLite writer to continue. [macOS mount flags](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/mount.h) · [Windows file sharing](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew) · [Windows ACL API](https://learn.microsoft.com/en-us/windows/win32/api/aclapi/nf-aclapi-getsecurityinfo)

The reader rejects symbolic links and Windows reparse points for the database, WAL, shared-memory and rollback-journal files. It checks directory and file identities before and after a read. Live WAL coordination requires accessible shared memory. SQLite can initialize its WAL coordination files when opening a clean WAL-mode database. Reads preserve the database and WAL contents without checkpointing, migration or repair. If the files or directory are replaced, the list offers a retry. Lock and other temporary database failures are also retryable. [SQLite read-only WAL](https://www.sqlite.org/wal.html#read_only_databases)

On all three OSes, locations that fail the storage checks and unsupported schemas use standard App Server lists. On macOS and Windows, missing Python or SQLite also triggers that fallback. A readable rollout can still supply verified collaboration mode, model, effort and timestamps when its SQLite projection is unavailable.

A fresh pinned plain projection can locate the requested turn and the preceding interval after the last indexed turn. The reader validates byte and ordinal bounds and compares matching lifecycle endpoints. Missing or stale rows, unsupported ranges and synthesized migration records fall back to bounded rollout scanning. For compressed histories it streams logical JSONL and checks comparable projected boundaries against observed positions. Positions refer to decompressed JSONL bytes, including each newline. [Pinned rollout migration](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/thread-store/src/local/rollout_migration.rs)

### Compression and lineage

The reader supports both `.jsonl` and `.jsonl.zst`, including compressed fork sources. It feeds the verified file snapshot to zstd over stdin and consumes decompressed records from stdout. Fixed CLI arguments enforce a 64 MiB decoder memory limit. The reader bounds compressed input, logical output and time, without a temporary decompression file. The helper reaps the decoder on errors and deadlines. Native cancellation uses the Unix process group or Windows Job Object. Linux also uses a parent-death signal. Windows places the decoder in a job that terminates it if Python exits abruptly. Corrupt or truncated streams produce unavailable metadata. A missing zstd executable leaves SQLite lists and plain rollout recovery available. [Windows Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)

A paginated fork header names its base by immutable rollout ID and exclusive byte and ordinal positions. The reader validates both cutoff dimensions and traverses only the contributing ranges, with cycle and depth checks. Owner checks distinguish a parent's inherited history from a later rollout of the same thread. A legacy fork can contain a copied prefix. In that format a unique durable original owner is required to attribute a copied turn. Archive and compression can relocate a source without changing its physical identity. The reader rechecks each contributing file’s OS-specific identity, size and change times. Replacement, concurrent changes and ambiguous lineage fail closed. If an ancestor is missing, unreadable or requires an unavailable zstd executable, verified newer segments retain their metadata and the UI reports incomplete inheritance. [Pinned lineage walk](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/thread-store/src/local/rollout_lineage/walk.rs)

## Scheduling, limits and deployment

The selected conversation queues work on open, pagination, completed turns, reconnect and explicit refresh. One worker per connection coalesces triggers. It merges cached results with new pages only when the validated source fingerprints agree. Connection retirement, thread selection, explicit refresh and relevant archive or revert events retire evidence and pending work. A fresh metadata-only native read checks the selected source before and after extraction. Updates touch the existing metadata elements and retain the timeline and composer nodes.

Each invocation accepts at most 25 turns, 160 items and 60 KiB of request JSON. It processes up to 64 MiB of logical rollout bytes and 16 MiB per record, with up to eight lineage segments and bounded path discovery. The browser targets up to four batches. A newly loaded history page takes priority, with remaining space assigned to the newest loaded turns. Python has an eight-second deadline, the native command has a ten-second timeout, and browser stdout is capped at 128 KiB. Rollout records without a complete matching lifecycle, ambiguous legacy rollback, unreadable ancestors, unsupported layouts and histories beyond these budgets can leave fields unavailable. Metadata recovery does not run periodically.

The override increases the consequences of a compromised browser or App Server connection. The fixed scripts limit what this feature requests. A client with direct command-capable RPC access can make its own requests. Retain the project's production authentication and Origin requirements and its documented private-only rootless deployment boundary. [Deployment guidance](deployment.md)

## Verification

Run `python3 -B -m unittest discover -s tests/python -p 'test_thread_list.py'` and the same command with `-p 'test_history_metadata.py'` on Linux and macOS. On Windows, use the same arguments with `py -3` or the installed Python 3 executable. These tests exercise the same helper source on each host. They compare direct and linked directory results for lists, read receipts and history indexes, assert the resolved `mode=ro` URIs, and verify that a WAL-only commit is visible with the writer open while the database and WAL bytes are preserved. Linux cases cover reading through a UID 65534 ancestor at `0755`, rejecting it at `0777`, rejecting a final directory with an unexpected owner, and rejecting simulated network mounts. Other platform cases cover Unix linked database files and directory replacement, macOS mode bits and ACLs, and Windows junctions, ACLs and simulated mapped drives.

| Host | Native App Server coverage |
| --- | --- |
| Linux | Earlier native 0.171.0 runs verified direct SQLite lists, receipts and history indexes, including a Unicode SQLite directory in production Chrome. A later native fixture fell back to standard RPC listing and rollout metadata because the former ownership guard rejected `/` as UID 65534. See the [roadmap](roadmap.md#linux-directory-ownership) for direct Python verification of the revised guard. Native App Server verification of this revision remains pending. Nested bubblewrap blocked the earlier default-policy deny-read control. |
| macOS | Mocked Chrome covers missing Python and fallback to native lists and timestamps. Python fixture execution and real-device App Server verification remain pending. |
| Windows | Mocked Chrome covers saving a drive path for another endpoint, selecting and sharing the launcher, streaming Unicode requests, native list fallback and independent metadata recovery. Python fixture execution and real-device App Server verification remain pending, including a mapped share and decoder termination under App Server. |

Run the project typecheck, Vitest, mocked Chrome and production build alongside the Python tests. The portable production Chrome fixture uses a disposable Codex home, an inherited SQLite directory, and a loopback model provider. Run it with the native Codex 0.171.0 executable and Chrome installed on the target OS. The fixture checks the command replies as well as the UI, so a standard RPC fallback cannot pass the SQLite checks. Use the same arguments with the installed Python 3 executable on Windows.

```sh
npm run build
python3 -B tests/native/local_history_storage.py --codex /path/to/codex
```

The more extensive sidebar comparison and history fixtures run on Linux.

```sh
python3 -B -m unittest discover -s tests/python
python3 -B tests/native/sidebar_lists.py --codex /path/to/codex
python3 -B tests/native/phase8a.py /path/to/codex
npm run build
python3 -B tests/native/phase8a.py /path/to/codex --browser
git diff --check
```

The Linux App Server 0.171.0 fixture generates real legacy and paginated histories with a loopback Responses provider. It verifies separate model and effort values, an alternate SQLite directory through both the endpoint override and an inherited `CODEX_SQLITE_HOME`, indexed byte ranges, full and historical native forks, a nested fork, archived and restored lineage, independent native intermediate response and steering times, physical rollout replacement after an external revert, restart, native migration, native compression, and unchanged history/database file contents after recovery. It also verifies native command cancellation and rejection of the prohibited combined permission arguments. The fixed reader runs with the out-of-sandbox policy and its mount namespace matches the App Server executor's namespace under a restricted default profile. The ordinary deny-read control reached the nested bubblewrap setup restriction in the development environment before the file read. Mocked Chrome verifies policy rejection and preservation of timestamps and composer interaction. The production build in Chrome also recovered real compressed-ancestor metadata through a loopback relay, preserving provenance, timestamps and the local draft after reload. This exercised stored-history recovery on the restricted fixture; attempting to resume a sandboxed session still hit the runner’s nested bubblewrap limitation.

For acceptance on a host that supports the ordinary Linux sandbox, run the fixture with `--require-sandbox-control`. This makes a nested sandbox setup failure fail the check. Use `--managed-policy` separately on a disposable host with an existing system `allowed_sandbox_modes` requirement that excludes `danger-full-access`. It checks the requirement reported by App Server and verifies that App Server rejects the bundled command's explicit policy. A host without the required policy fails the preflight.

Authenticated-provider and remote deployment acceptance remain pending. Native admin-enforced policy rejection requires a managed test host. The native attached-thread fixture verified child-owned history and exclusion of parent records, including when a request explicitly lists parent item IDs. A native subagent received parent context through a context fork. The reader recovered its own response metadata and excluded the parent turns even when their item IDs were included in the request.

## In-progress turn metadata

The selected thread starts recovery when a turn starts or is restored after reconnect or navigation. The reader scans the selected rollout within the existing limits. It checks the matching `task_started` and that the lifecycle is still open. The footer can show model and effort from a matching `turn_context` before the first text response. Collaboration mode can appear from the start alone. Live recovery uses the selected rollout. Legacy forks with copied records require durable ownership evidence for the selected thread. A model reroute changes the model to **conflicting evidence** and preserves independently verified effort.

Mode, model and effort appear independently. A verified reply that no longer establishes a matching open turn retires all three live values. A missing field or a changing source triggers a retry after 500 ms and a final retry 2 seconds later. **Refresh historical metadata** restarts recovery, and completion requests saved metadata, including any mode still missing after the live retries. A thread switch or reconnect discards pending results from the prior selection or connection. Completion, interruption and failure retire live model and effort and use validated saved evidence as it becomes available.

### Live verification

Python regressions cover incomplete lifecycles, other-turn and fork isolation, concurrent appends, reroutes, and distinct missing, `null` and `none` values. Unit tests cover turn identity, retry timing and exhaustion, cancellation on interruption or failure, and exact live reroute attribution after the historical cache reaches capacity. Mocked Chrome covers delayed evidence, streaming and subsequent responses, reroutes, manual refresh, thread switching, reconnect, and delayed replies arriving after navigation or completion.

Type checking, all 229 unit tests, all 40 Python tests, all 118 mocked Chrome tests, and the production build passed.

Production Chrome on the development machine verified a native App Server 0.172.0 turn through a loopback Responses provider. The provider held completion while Chrome displayed **Turn model** `gpt-5.4` and **Turn effort** `low` on the generating response. The test compared both labels with the matching rollout context before releasing completion and verified the transition to **Recorded model** afterward. Acceptance on the user's target device with the authenticated `gpt-6.2-astra` / `high` turn remains pending. On that device, compare both visible labels to the same-turn rollout before `task_complete`, then confirm the labels retire when the turn finishes.

### Item timestamps and the turn footer

Mocked Chrome covers normal and multiple responses, Proposed plan only, operations only, interruptions, older items with missing timestamps, live-to-saved attribution, model conflicts, inherited fork history, reload and mobile disclosures. The pinned App Server 0.171.0 loopback fixture matches the Proposed plan item ID and the start and completion milliseconds from its notifications against native saved history on a fresh connection. It also recovers attribution after a matching `turn_aborted` record. Production Chrome shows the same plan completion time and recovered turn attribution after page reload.

Type checking, 260 unit tests, 43 Python tests, 151 mocked Chrome tests and the production build passed for this change.

The response breakdown regression uses a synthetic Qwen-shaped history with empty response text. Mocked Chrome verifies that equal displayed values hide the breakdown, including when a field is absent or explicitly unavailable. It also verifies that the breakdown opens for differences in model, recorded effort, unspecified effort and conflicting evidence. Type checking, the unit suite, the mocked Chrome suite and the production build passed.

### Plan badge verification

```sh
npm run build
python3 -B tests/native/plan-posts.py /path/to/codex
```

Production Chrome with native App Server 0.171.0 and a loopback Responses provider showed **Plan** after the native acknowledgment. Chrome reloaded while the provider held the response and restored the badge at the original post with the same turn ID and timestamp. The turn was still running when the fixture released the response. Chrome then sent an explicit Default turn and reloaded. After history recovery, the earlier Plan post retained its badge and the Default turn showed neither a badge nor an end-of-turn notice.

Python regressions cover start-only evidence, mode disagreement, source ownership, archived ancestors and compression. All six focused rollout tests passed. At the time, the full Python suite reported 20 SQLite failures because the old guard rejected `/` as UID 65534. The native Chrome fixture recovered mode from the verified rollout through the ordinary App Server connection.

Unit tests cover validated modes, independent partial evidence and both retry delays. Mocked Chrome verifies the exact text, position and count of the mode indicators, including turns with multiple posts. It covers send rejection, pre-acknowledgment and acknowledged posts, composer changes, supplementary inputs, conflicting or missing rollout evidence, completion, thread switches, pagination of inherited history, and replacement of stale mode evidence after refresh. Reconnect coverage verifies that an unchanged source avoids rereading unchanged turns and that a different home rereads those turns after reconciliation. Changing to an unsupported OS clears the retained mode even when no reader is available.

Type checking, all 345 unit tests and the production build passed. The full mocked Chrome run passed 332 of 333 tests. The [documented 390 px composer focus case](roadmap.md#icon-button-spacing) passed on a focused rerun.
