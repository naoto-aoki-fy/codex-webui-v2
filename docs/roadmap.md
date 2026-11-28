# Roadmap

P0 covers critical reliability, correctness and security. P1 covers essential daily use. P2 covers important usability and product capabilities. P3 covers advanced or optional work.

Implementation and verification are tracked separately. Implemented indicates a change exists. Verified must name the evidence and its limits. Blocked identifies a specific dependency or environment gap.

| Phase | Task | Priority | Scope | Implementation | Verification |
| --- | --- | --- | --- | --- | --- |
| 1.0 | MVP-01 | P1 | Static client, threads, prompts, streaming, interruption and approvals | Implemented | Verified in mocked Chrome. See native fixture scope in the [deployment guide](deployment.md#verification). |
| 1.0 | MVP-02 | P1 | Production and rootless Nginx, Tailscale and GitHub Pages | Implemented | Local rootless and Pages proxy checks passed. Hosted Pages publication verified. Production proxy and remote tailnet acceptance pending. |
| 1.5 | QA-01 | P0 | RPC safety, recovery, draft preservation and approval lifecycle | Implemented | Unit and mocked browser coverage. Native scope recorded separately. |
| 1.5 | QA-02 | P0 | Review deployment trust boundaries and safe rendering | Implemented | Plain-text rendering exercised in Chrome. Private permissive Origin risk remains. |
| 1.5 | QA-03 | P1 | History reconciliation, streaming performance and CI | Implemented | Local tests and hosted main-branch CI passed. The resulting Pages deployment succeeded. |
| 1.5 | QA-04 | P1 | Pinned protocol, development guidance and verification record | Implemented | Authenticated model and remote deployment acceptance pending. |
| 1.5 | QA-05 | P1 | Authenticated provider and remote deployment acceptance | Planned | Blocked locally by the lack of an isolated authenticated fixture and configured Serve endpoint. |
| 2 | CONV-01 | P1 | Conversation rendering and additional native items | Implemented | Unit and mocked Chrome checks cover streaming Markdown, content safety, code copying, native item presentation, and mobile layout. With App Server 0.171.0 and a local model fixture, Chrome rendered Markdown and reasoning summaries, copied code on loopback, and reloaded native history. The Chrome clipboard fallback also worked on a local non-secure HTTP origin. Authenticated provider and remote deployment verification remain pending. |
| 3 | COMPOSE-01 | P1 | Model catalog, reasoning effort and per-thread composer preferences | Implemented | Unit and mocked Chrome cover validation, reload and endpoint isolation. Native 0.171.0 fixture checks covered pagination, model and effort overrides and effective settings updates. |
| 3 | COMPOSE-02 | P1 | Native collaboration modes and Fast | Implemented | Mocked Chrome covers preset and tier availability. Native 0.171.0 fixture checks covered Plan Mode and the advertised priority tier. Authenticated provider acceptance is pending. |
| 3 | COMPOSE-03 | P1 | Steering during active turns | Implemented | Mocked Chrome and unit checks cover draft retention and duplicate guards. A native fixture accepted matching turn IDs and rejected stale ones. |
| 3 | COMPOSE-04 | P1 | Native structured user-input requests | Implemented for `item/tool/requestUserInput` | Mocked Chrome covers multiple requests and approvals. A native blocking Plan Mode fixture verified response, replay after reconnect and cross-client resolution. Agent-message asynchronous questions are outside scope. |
| 4 | THREAD-01 | P1 | Native thread naming | Implemented | Mocked Chrome and 0.171.0 fixture verified rename and cross-client notification. |
| 4 | THREAD-02 | P1 | Archive, browse and restore | Implemented | Mocked Chrome and 0.171.0 fixture verified archive filtering, read-only history and restore. Server-side check and archive are separate operations. |
| 4 | THREAD-03 | P1 | Native pinning | Implemented | Mocked Chrome and 0.171.0 fixture verified native discovery, persistence, ordering and unpin. |
| 4 | THREAD-04 | P1 | Thread links and browser navigation | Implemented | Mocked Chrome verified reload, Back and Forward, mobile, clipboard and endpoint isolation. It also verified sidebar scroll restoration on mobile and independent sidebar and conversation scrolling on desktop. The production build opened native archived history under a repository path through a loopback test proxy. Hosted Phase 4 acceptance pending. |
| 4 | THREAD-05 | P1 | Native title and message search | Implemented | Mocked Chrome and 0.171.0 fixture verified both search scopes. The client uses native `updated_at` message pagination, which passed a same-second fixture where the default cursor skipped or repeated results. |
| 4 | THREAD-06 | P2 | Native read and unread status | Implemented for eligible durable local receipts | Mocked Chrome and 0.171.0 fixture verified revisions, conflicts, cross-client notification and reconnect. |
| 5 | PROJECT-01 | P1 | Native discovery, ordered grouping, empty projects and unassigned threads | Implemented | Verified native project pagination and ordering, and mocked project grouping, independent thread pages and collapse preferences. |
| 5 | PROJECT-02 | P1 | Create, update, reorder and delete projects | Implemented | Verified using the local 0.171.0 fixture and production Chrome. Deletion preserved histories and workspace files. |
| 5 | PROJECT-03 | P1 | Thread assignment and project-aware creation | Implemented for stored reassignment and native start | Verified native pin and cwd independence, cross-client updates, reload, and assignment during a running turn and from the archive. Listing and reassignment of new threads require their first turn to be stored. |
| 5 | PROJECT-04 | P1 | Server directory picker and local starting directory | Implemented | Native Linux verified with Unicode and symlink paths. Windows path handling is covered by unit tests. Native Windows acceptance is pending. |
| 5 | PROJECT-05 | P2 | Project-scoped search and environment selection | Partially supported | Native title filter implemented. Scoped message search and remote environment browsing lack the required pinned contracts. |
| 5 | PROJECT-06 | P2 | Recent activity and manual project order with per-destination preferences | Implemented | Type checking, unit tests, mocked Chrome and the production build passed. Native verification of the sort selector is pending. |
| 6 | BRANCH-01 | P1 | Conversation branching and CAP-001 Fork and Revert | Planned | Validate native cutoff semantics and branch and draft persistence. |
| 7 | WORKSPACE-01 | P2 | Workspace files and attachments | Planned | Investigate native file and attachment APIs and access boundaries. |
| 8 | PORTABLE-01 | P2 | CAP-002 Portable Fork and Portable Fork and Revert | Planned | Investigate native cross-provider injection, persistence and reopening. |
| 8 | METADATA-01 | P2 | CAP-003 Historical Response Metadata | Planned | Investigate durable per-response execution evidence. |
| 9 | ADVANCED-01 | P3 | Advanced capabilities | Planned | Assess native support and user value before choosing scope. |

See [Phase 5 verification](protocol.md#phase-5-verification), [Phase 4 verification](protocol.md#phase-4-verification), [Phase 3 verification](protocol.md#phase-3-verification) and [protected product requirements](product-requirements.md) for acceptance criteria. Future feasibility work starts with native APIs and does not authorize an application backend.
