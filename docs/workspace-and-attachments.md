# Workspace files and attachments

**Workspace files** opens the selected conversation’s native working directory on the connected App Server. Starting locations can include the assigned project’s native roots, the last workspace chosen for this endpoint, and the initial directory reported by the server. Project membership comes from thread metadata.

Use the path field to open an absolute server path. Open directory rows to navigate, and use **Parent directory** or **Refresh directory** to move up or retry a listing. **Details** on a directory, or selecting a file, shows available metadata, including symbolic-link status and modification time. You can copy the absolute path and, when the displayed path is lexically beneath the conversation cwd, copy its workspace-relative spelling. Large listings display 100 entries at a time from a single native response. The server resolves paths and applies its OS permissions.

## Finding and referencing files

The workspace dialog searches the conversation cwd using native `fuzzyFileSearch`. In the composer, type `@` at the beginning of a token, then type part of a filename. Use the arrow keys and Enter, or select a result directly. Escape closes the suggestions. **Insert path reference** in the workspace dialog inserts at the current cursor or replaces selected text. Paths with whitespace, backslashes, quotes or control characters are represented as quoted strings with escapes.

Both actions insert ordinary prompt text containing the absolute server path. Codex can resolve that path according to its execution environment and permissions. The native search decides relevance and ignore behavior. The browser debounces searches, uses the same native cancellation token for successive queries within each search control, and retires late responses when the query, endpoint, connection or conversation changes. Searches display up to 30 file matches.

## Image attachments

Use **Attach images**, drop files onto the composer, or paste an image into the message field. Ordinary text paste still works. The file picker remains available when drag-and-drop or clipboard image data is unavailable. Selecting an image never submits the prompt.

| Limit | Value |
| --- | --- |
| Formats | Static PNG and JPEG |
| Maximum per image | 2 MiB and 12 megapixels |
| Maximum per draft | 4 images and 4 MiB of original bytes |
| Maximum in all open drafts in a tab | 24 MiB of original bytes |
| Historical inline preview | Up to 2 MiB and 12 megapixels per static PNG or JPEG |

The browser checks image bytes and dimensions before decoding, then verifies that the image decodes. The composer displays a compact preview and the original filename and size when available. Remove invalid files or dismiss a selection-overflow warning after reviewing the retained files. Pending or invalid attachments block sending and steering. The browser sends original image bytes in native base64 data URLs, adding roughly one third to image payload size. At the draft byte limit, images contribute up to about 5.34 MiB of encoded data plus URL prefixes, JSON framing and any prompt text. Codex may re-encode images internally before sending them to the configured provider.

**Send** and **Steer** support image-only and mixed inputs. The native input list contains the draft text when present, followed by the selected images in order. Steer targets the running turn ID. New turns retain the existing execution settings flow. Successful acknowledgment clears only the submitted attachment IDs and the submitted revision of the text. If an outcome is uncertain, review refreshed history before explicitly sending again. The app keeps the draft and images in the page during reconnect and never replays the request.

Draft images live in the current tab, scoped by endpoint and native thread ID. They survive switching between threads or endpoints in the same page. A reload clears unsent image data. Text drafts and unconfirmed-send markers follow their existing persistence rules. The app sends inline image data as part of a turn and creates no workspace attachment files or upload directory. Codex owns storage and retention of the acknowledged inputs in native history.

## History and limitations

Open an **Inline image** disclosure to view a supported native history image. The original filename may be absent from the native input. Server paths, native file IDs, skill references and mentions are displayed when the item supplies them. Local attachments and remote image URLs get an unavailable representation. A missing file leaves its reference visible. The app never follows a remote history URL or reads a historical server path automatically. A native fork retains the native inputs through its selected boundary and does not need an attachment copy operation.

Workspace content previews, text copying and downloads require a bounded read. In 0.171.0, `fs/getMetadata` gives no byte size and `fs/readFile` returns an entire base64 file with no range or size precondition. The workspace browser therefore uses listing and metadata only, including for text, raster images, HTML and SVG.

Browser-local general file transfers are deferred. The native input union has no generic file input, and a browser-local path cannot identify a file on the host. The available `fs/writeFile` operation accepts an absolute path and base64 bytes, overwrites existing files, and follows symlinks. A metadata check before writing leaves a race. Safe transfer would require a native exclusive, path-safe upload operation and a verified model reference contract. The app exposes no upload directory configuration or cleanup operation.

App Server access exposes filesystem capabilities available to the server process’s OS user. Restrict the endpoint with the existing deployment access controls. The browser’s path and content checks validate UI inputs. The host and deployment control access. [Deployment and development](deployment.md)

See the [native verification record](protocol.md#phase-7-verification) and [roadmap](roadmap.md#roadmap) for platform and deployment coverage.
