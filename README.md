# Codex WebUI

A static, vanilla TypeScript client for Codex App Server. Open and resume threads, send prompts, follow output, steer or interrupt turns, and answer approvals and structured questions.

Use the sidebar thread actions to rename, pin, archive, restore, copy a link, or mark supported threads read or unread. **Archived conversations** opens stored history without restoring it. Use **Search threads** to search titles and previews or persisted user and assistant messages on the connected server.

Use **New project** to register existing directories on the App Server host. Projects keep their server-defined order and can contain several roots. Start a thread from a project to preselect its first root, or use **New thread** to choose a project and working directory. **Browse directory** lists directories on the server. You can also enter an absolute path. **Move to Project** in thread actions changes the native assignment while preserving the thread’s working directory, history and pin. Deleting a project leaves its conversations and workspace files available. See [Projects and workspace selection](docs/protocol.md#projects-and-workspace-selection).

Use **New thread** to choose a configured model provider, model and reasoning effort. One App Server connection can open conversations from several providers. The sidebar shows and filters by provider. **Connection Settings** shows the App Server default and offers a confirmed server-wide change when allowed. See [Model providers](docs/model-providers.md).

Conversation URLs use `#/thread/<threadId>` and work under a GitHub Pages repository path. A link opens the thread on the currently configured App Server. Open `#/` to return to the thread list. See [thread management and synchronization](docs/protocol.md#thread-management) for details.

The conversation timeline renders agent replies as Markdown with copyable code blocks. It shows reasoning summaries, plans, command details, and file diffs when App Server provides them.

Historical messages show recorded item times and, where available, the recorded model and reasoning effort. Select a timestamp to inspect its full local date and time. Linux recovery uses fixed read-only Python scripts through a dedicated outside-sandbox App Server command. See [historical response metadata](docs/historical-response-metadata.md) for history formats, host requirements and configuration.

Use **Fork** in an idle, stored conversation to open a separate native conversation with its history. Use **Fork** in the footer of a completed, interrupted or failed turn to include history through that turn. Later turns are excluded, and any live work, approvals and questions stay in the source conversation. The fork starts with its own empty draft. Its title uses the parent’s displayed title with a generation prefix such as `Fork: ` or `Fork[2]: `. Both conversations use the same working directory and current files. Forking leaves files unchanged and provides no filesystem isolation. If a fork is unconfirmed, check the thread list before repeating it. See [native conversation forking](docs/protocol.md#native-conversation-forking).

Open **Execution settings** beside the message field to choose a server-advertised model, reasoning effort and collaboration mode. Plan Mode and Fast appear when App Server advertises the relevant support. Settings and drafts are saved independently for each endpoint and thread. Automatic settings retain the thread’s native configuration. During a running turn, use **Steer** to send an additional instruction to that turn. The conversation’s question count and **Pending questions** in the sidebar open unanswered requests for the displayed thread. The thread list marks threads with unanswered questions as **Waiting for input**. See the [protocol guide](docs/protocol.md#composer-and-execution-settings) for capability and recovery details.

Open **Workspace files** to browse the conversation’s server-side cwd, inspect metadata, copy paths, or insert a path reference. Type `@` in the composer for native filename completion. Use **Attach images**, drag-and-drop, or paste to send PNG and JPEG images. Draft images stay in the current tab.

On supported Linux App Servers, **Workspace files** also offers bounded text and image previews, text copying and binary downloads. **Attach files** prepares general files for upload and adds server path references to new turns. With **Attachment directory** blank in **Connection Settings**, uploads go directly into the current thread’s working directory. Set an existing private directory there to use it for every thread on that connection. These operations use sandboxed App Server commands and bundled scripts with Python 3.8 or newer on the host. See the [setup, limits and retention policy](docs/workspace-and-attachments.md).

Use Node.js 22.12+ on the 22.x line, Node.js 24.x, or Node.js 26+. Browser tests use Google Chrome.

```sh
npm ci
npm run dev
npm run typecheck
npm run build
npm test
npm run test:browser
```

The build writes the site to `dist/`. See [deployment and development](docs/deployment.md) to connect the UI to Codex, including [rootless Nginx with optional Tailscale access](docs/deployment.md#rootless-nginx) and [GitHub Pages with Tailscale Serve](docs/deployment.md#github-pages-with-tailscale-serve). See [architecture and scope](docs/architecture.md), [protocol compatibility](docs/protocol.md), and the [roadmap](docs/roadmap.md).
