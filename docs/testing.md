# Developer testing

The browser suite uses installed Google Chrome with mocked App Server connections. Keep `npm test`, `npm run test:browser`, and `npm run build` for direct runs. They are also the underlying Vitest, unfiltered Playwright and build commands used by the staged workflow.

| Command | Checks |
| --- | --- |
| `npm run test:select -- <options>` | Only the explicitly selected stages, browser tags and cases |
| `npm run test:smoke` | Existing cases tagged `@smoke` |
| `npm run test:impact -- --base <ref>` | Selection and rationale without starting Chrome |
| `npm run test:affected -- --base <ref>` | Smoke and affected Chrome cases in one run |
| `npm run test:full` | All Vitest and Python unit tests, then unfiltered Chrome |
| `npm run verify:partial -- --base <ref>` | Type checking, all Vitest and Python unit tests, then smoke and affected Chrome in one run |
| `npm run verify:full` | Type checking, all Vitest and Python unit tests, unfiltered Chrome and the production build |

Python unit tests use `python3 -B -m unittest discover -s tests/python`. The staged impact and full commands stop on failure. The verification commands do not install tools. The impact, smoke and full commands accept optional integer `--workers` and `--retries` overrides after `--`. Without overrides, the existing Playwright settings apply.

## Select checks directly

Use the scope requested by the user during development and on the final commit. When none is specified, select the stages, browser tags and cases directly related to the changes. Run `verify:full` to verify every stage and case.

| To | Run |
| --- | --- |
| See stages and browser tags | `npm run test:select -- --list` |
| Find browser cases with "history" in the name | `npm run test:select -- --list browser --search history` |
| List TypeScript unit cases | `npm run test:select -- --list vitest` |
| List Python unit cases | `npm run test:select -- --list python` |
| Run one case | `npm run test:select -- --case <ID>` |
| Run type checking and notification browser tests | `npm run test:select -- --stage typecheck --tag notifications` |
| Run all checks | `npm run verify:full` |

With no arguments, the command prints usage. Listing a runner loads test definitions but does not run test bodies or start Chrome. Use `--search` with a runner listing for a case-insensitive substring of the full case name. Copy IDs from the listing for the current worktree. Expanded Vitest and Playwright variants have their own IDs. In Python, a unittest method is the selectable case, including any subtests it calls.

Repeat `--stage`, `--tag` or `--case` to take their union. `--stage vitest`, `--stage python` and `--stage browser` select an entire runner. The `typecheck` and `build` stages do not collect tests. The existing production build includes type checking, so naming both runs it only once. Tags select browser cases and accept an optional `@` prefix. They do not automatically include smoke. Duplicate or overlapping requests run once. Only the requested runners are collected. All IDs and tags are validated before execution. If Playwright cannot represent a filtered selection exactly, the command errors instead of adding cases or falling back to the full suite.

The summary reports scope, passed, failed, skipped and unattempted cases, and elapsed time. A selected failure, unresolved runner error or plan mismatch returns nonzero. A valid selection runs each requested stage even if another stage fails. Use `npm --silent run test:select -- ... --json` for exact planned IDs and timings, with runner diagnostics on standard error.

## Choose a baseline

Record the task's starting commit before editing. Keep using that commit through later commits and repairs so partial checks cover the whole task.

```sh
START_SHA=$(git rev-parse --verify HEAD)
npm run test:impact -- --base "$START_SHA"
npm run verify:partial -- --base "$START_SHA"
REPORT_PATH=$(mktemp)
npm --silent run test:affected -- --base "$START_SHA" --json > "$REPORT_PATH"
```

Save reports outside the worktree, or move them under an ignored output directory after the browser has finished. A new report in the worktree root counts as an unknown path. The selector compares the exact resolved baseline commit to HEAD, not a merge base. It also collects staged, unstaged and nonignored untracked paths separately. This means a staged edit later undone in the working tree still participates. Check the report's resolved commit, current HEAD and local changes before using its evidence.

An empty diff or non-runtime-only changes run smoke and report why. Changed or added browser specs contribute all their discovered cases, regardless of area. Deleted and renamed browser specs trigger full coverage. Shared app code, transport, RPC, protocol, fixtures, dependencies, global configuration and selector files also trigger full coverage. Unknown paths fall back to full, not smoke. The explicit non-runtime rules cover documentation, licensing, `previews/` design assets and inputs used only by unit, Python or native tests. Treat a path as non-runtime only if the app and mocked browser suite cannot consume it.

An impact selection also falls back to full if Playwright's `--test-list` cannot express it exactly. For example, a literal `›` in a selected title or a newline in a selected filename cannot be written into the list. A selected title path can also match an unselected case in the same file and project if it is a prefix of that case's title path. `test:impact` reports the reason and identities without running tests.

The spec that registers a test owns its identity, even when a helper supplies the declaration. An edited spec includes all those cases. If a selected case is declared outside its owner, the literal list cannot reliably load the owner and match the helper's declaration, so the plan uses unfiltered coverage. A selected project linked to setup or teardown also triggers unfiltered coverage so the plan includes the prerequisites Playwright will run. Discovery reads those links from the installed reporter API in the same listing pass. Unrelated independent projects can still be selected narrowly.

The dedicated smoke command runs only the discovered smoke identities. It uses `--test-list` when the list is exact and a Playwright reporter checks the planned identities and excludes other cases before their bodies can run. That check also handles smoke identities the list cannot express. Keep smoke cases independently runnable, as this command skips project dependencies and uses temporary browser output and last-run metadata so it does not disturb another run's artifacts.

## Maintain tags and the map

Use Playwright's test details `{ tag: ... }`. Tag a focused group with `test.describe('', { tag: '@history' }, ...)` to avoid changing full titles. Tag meaningful behaviors individually in mixed specs. Each discovered case must have at least one of these functional tags.

| Tag | Behavior |
| --- | --- |
| `@connection` | Startup, endpoint configuration, reconnect and diagnostics |
| `@threads` | Thread lists, search, projects, routes and navigation |
| `@fork` | Fork actions, destination discovery, retry and recovery |
| `@history` | Saved and live items, Markdown, timeline, metadata and scroll |
| `@composer` | Message entry, send and steer, draft lifecycle and send recovery |
| `@workspace` | Workspace paths and commands, files, images and attachments |
| `@providers` | Provider routing, models, execution settings and run controls |
| `@goals-skills` | Thread goals, saved goal text, skills, plugins and apps |
| `@approvals-subagents` | Approval and question requests, subagent activity and navigation |
| `@notifications` | Desktop notifications, favicon and visible badge state |
| `@demo` | Browser-only scripted demo, isolation and production subpath startup |

Use `@persistence`, `@mobile`, `@protocol` and `@markdown` as additional tags where cases assert storage or restored state, narrow or touch interaction, wire behavior, or shared Markdown rendering and file previews. Add `@smoke` sparingly. Smoke must stay nonempty, fast and representative of startup, reading an opened thread, sending a message and reconnecting after an uncertain send. Keep parameterized variants and their titles intact. When changing classification alone, capture the unfiltered `--list --reporter=json` before and after, then require exact equality by project, repository-relative spec path and full title path. Ignore line changes, tag lists and listing order in that comparison.

Write a single `@` prefix in Playwright tags. Its JSON reporter removes that prefix, so the selector compares the reported names as-is. A double prefix does not count as a functional or smoke tag. Unrelated title tokens can coexist with a valid functional tag.

Review [the path map](../scripts/test-impact-map.mjs) when moving or changing code. Enumerate each consumer, including indirect ones. For example, the Markdown renderer affects live and saved items as well as workspace links, and the raw goal-text Python helper is imported by the browser goal editor. Use a full rule when the impact is broad or uncertain. Update the selector regressions for new mapping behavior and check an actual discovery report before relying on a narrow run.

## Record evidence

For machine-readable impact reports, use `npm --silent run <command> -- ... --json` and save standard output. Browser and unit test logs go to standard error in JSON mode. The report identifies the baseline, HEAD, working-tree sources, path statuses, fallback reasons, overlapping group counts and unique identities. The execution check compares project, spec and full title against runner results and guards against unattempted cases. Deliberate Playwright skips and flaky results are separately counted. Failed discovery, empty smoke, invalid tags or a plan/result mismatch are errors.

Before final verification, put the measured intermediate evidence in the roadmap and commit all intended changes. Record the final revision with `git rev-parse --verify HEAD`. Use `git diff --exit-code HEAD --` and `git status --short --untracked-files=all` to confirm tracked files match that revision and no untracked files affect verification. Run the chosen scope on those exact committed inputs, then check the SHA and input state again. Use an exact committed snapshot if unrelated edits affect verification inputs. Report "selected verification" or "full verification" with the validated SHA, command or scope, exit status, counts including skips or retries, and elapsed time when measured. After any change to that revision, repeat final checks and report the new SHA. Native App Server, authenticated-provider and actual deployment checks are separate. See the [protocol](protocol.md) and [deployment](deployment.md) guides for those environments.

### Measure selection savings

Measure wall time around the complete commands, including discovery and selector overhead. Use the same application bytes, Chrome build, workers and retries for each selected and unfiltered run. Report the number of runs, environment, exact application revision, case counts, time and percentage reduction.

To benchmark selection without changing application bytes, use disposable Git scenarios. Run the following from the real app revision. Run each variant sequentially to avoid competing Chrome processes. The scenario Git commits are selector inputs only and are not the application revision.

```sh
APP_SHA=$(git rev-parse --verify HEAD)
SCENARIO=$(mktemp -d)
git -C "$SCENARIO" init -q
git -C "$SCENARIO" -c user.name='Impact benchmark' -c user.email='impact@example.invalid' \
  -c commit.gpgsign=false commit --allow-empty -qm 'Benchmark baseline'
SCENARIO_SHA=$(git -C "$SCENARIO" rev-parse --verify HEAD)

mkdir -p "$SCENARIO/icons" "$SCENARIO/src/ui"
touch "$SCENARIO/icons/favicon-dark-notification.svg"
time env GIT_DIR="$SCENARIO/.git" GIT_WORK_TREE="$SCENARIO" \
  npm --silent run test:affected -- --base "$SCENARIO_SHA" --workers=1 --retries=0 --json

rm "$SCENARIO/icons/favicon-dark-notification.svg"
touch "$SCENARIO/src/ui/message-recovery.ts"
time env GIT_DIR="$SCENARIO/.git" GIT_WORK_TREE="$SCENARIO" \
  npm --silent run test:affected -- --base "$SCENARIO_SHA" --workers=1 --retries=0 --json

time npm run test:browser -- --workers=1 --retries=0 --reporter=dot
rm -r "$SCENARIO"
```

The favicon selects notifications and smoke. Message recovery selects composer, persistence and smoke, with overlapping cases counted once. To reproduce the recorded benchmark, use the roadmap's application revision, task baseline and sentinel paths. Commit each scenario's sentinel before editing it, then run each selected command with `--workers=4 --retries=1`. For the unfiltered arm, time `npm --silent run verify:partial -- --base "$TASK_BASE" --workers=4 --retries=1 --json` against the actual project Git metadata and the same application inputs. Subtract the JSON stage times for `typecheck`, `vitest` and `python` from total wall time to leave the browser and selector costs. The standalone unfiltered command in the example omits the selector cost.

Compute elapsed savings as `(unfiltered time - selected time) / unfiltered time × 100`. See [the roadmap](roadmap.md#impact-based-test-selection) for recorded results.

## Shared thread menu checks

For both ellipses, check the decorative artwork and unchanged accessible names before and after pin, archive and read-state changes. Measure the main menu against its widest row, including the artwork, gaps, padding and Related threads arrow. Verify the 8 px viewport inset and the retained 19 rem submenu width where it fits. On mobile, check the restored main width, 44 px targets and focus return after Back and Left Arrow.

Mocked Chrome verifies the six items in order from the header and sidebar at 1280 and 390 px. Keep conversation A displayed while opening row B: assert no navigation, B’s parent and source links, descendant query `ancestorThreadId`, selected rename text and mutation ID, read-state update ID, and Properties heading. Cover empty successful lists, multiple and nested descendants at one level, known links during loading and error, explicit retry, row changes and endpoint retirement during pending reads, section replacement and archive confirmation, Restore, outside dismissal, keyboard navigation, mobile Back, a related link to the already-displayed conversation, screen-edge placement, last-item reachability in a short desktop viewport, trigger movement outside the viewport, and Escape focus restoration. Also hold a descendant response between pointer down and pointer up on a known parent link, using one and 30 descendants at normal and bottom-edge positions. Verify that loading and result updates preserve the link and its position. On desktop and mobile New thread screens, reject an immediate sidebar read-state action, assert an attributed visible error and unchanged draft, then explicitly retry and require exactly one additional mutation and cleared feedback. Overlap actions on two rows, testing an older rejection after newer success and two rejections; retain each target’s warning and clear only the target retried through Properties or the common menu. Also hold a press on Properties across an unrelated read-state notification and require one activation. Unit tests verify per-thread failure retention, retry clearing and reconnect retirement. The retained Fork regressions use the latest or earlier terminal turn footer.

The native `tests/native/subagents-browser.mjs` verifier opens **Conversation actions → Related threads**, follows the native descendant IDs, and returns via the same submenu’s **Back to parent** link. Run it through the existing `tests/native/subagents.py ... --browser` workflow described in [the protocol guide](protocol.md#subagent-conversations). Updating the verifier does not constitute native execution evidence.

## Sidebar options and composer icons

Sidebar options cover the empty initial pin strip, independent pin toggles for all six rows, menu order, reload, keyboard focus and overflow at 320 px. The connection fixture holds initialization to check both copies of the status and action availability through disconnect and reconnect. The thread list refresh is exercised from **List options**, including search and archive access. The sidebar options module maps to threads, connection, persistence, mobile and demo. Shared markup, styling and bundled icons still select unfiltered Chrome.

At 320 px in each theme, mocked Chrome checks the composer’s eight icon assets, accessible names, Tab order, label alignment, and the pending policy note. It checks the Plan mode item icon independently of the selection checkmark and verifies that the conditional controls stay hidden on the new-thread screen.
