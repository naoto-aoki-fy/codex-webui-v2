# Workspace files and attachments

**Workspace files** opens the selected conversation’s native working directory on the connected App Server. Starting locations can include the assigned project’s native roots, the last workspace chosen for this endpoint, and the initial directory reported by the server. Project membership comes from thread metadata.

Use the path field to open an absolute server path. Open directory rows to navigate, and use **Parent directory** or **Refresh directory** to move up or retry a listing. **Details** on a directory, or selecting a file, shows available metadata, including symbolic-link status and modification time. You can copy the absolute path and, when the displayed path is lexically beneath the conversation cwd, copy its workspace-relative spelling. Large listings display 100 entries at a time from a single native response. The server resolves paths and applies its OS permissions.

## Finding and referencing files

On the **New thread** screen, select the **Create new thread** check icon at the far left below the message field to open an empty thread with your draft. Then use the **+** menu for attachments or open **Workspace files** to search before sending.

Open **+ → Workspace files** and enter part of a filename in **Search files in the conversation workspace**. The dialog searches the conversation cwd using native `fuzzyFileSearch`. Select a result, then choose **Insert path reference** to insert at the current cursor or replace selected text. The composer treats `@` as ordinary text. Paths with whitespace, backslashes, quotes or control characters are represented as quoted strings with escapes.

The inserted reference is ordinary prompt text containing the absolute server path. Codex can resolve that path according to its execution environment and permissions. The native search decides relevance and ignore behavior. The browser debounces searches, uses the same native cancellation token for successive queries, and retires late responses when the query, endpoint, connection or conversation changes. Searches display up to 30 file matches.

## File previews in conversations

Select a local link in a message, plan or Markdown file preview to read it from the connected App Server. Absolute paths and hostless `file:///…` URLs address server files. Relative paths resolve against the conversation's working directory or the open file's directory. The browser normalizes dot segments before sending the path, and a directory destination requires the workspace browser. For example, `[Source](src/app.ts:42)` shows the first 256 KiB of `src/app.ts` as UTF-8 text, with line 42 highlighted if it falls within the range. **Open complete text** reads up to 10 MiB and opens it as plain text in a separate tab with its opener detached. Use `./README:4` to make an extensionless line reference unambiguous.

Selecting a `.md` or `.markdown` file opens **Preview** in Workspace files and from a conversation link, regardless of filename case. A link with a line number opens **Source** and highlights the requested line when available. Switch between the views using the same loaded range, or expand the file to fill the screen. The header copies the original text. A truncated preview shows the displayed and total byte counts and offers **Copy visible preview**. **Copy complete file** retrieves the complete text up to 10 MiB when needed. `.mdx` opens as source text.

PNG, JPEG, WebP, AVIF and GIF display inline when their bytes and dimensions pass validation and the browser decodes them. This includes animated PNG, WebP, AVIF and GIF. The preview limit is 12 megapixels. **Save original file** reads the file again and saves its original bytes under the server filename. Other files download as binary data under their original filenames. Conversation downloads and image reads use the existing 10 MiB transfer limit and the Linux command-assisted reader described below.

**Show current image** on an `imageView` operation reads the current path recorded in that native item. Opening history and expanding operation groups leave file retrieval idle. Bare paths, paths in code and remote image alt text appear as text. Web links continue to open in a separate tab. Closing a preview or its operation group, removing the item, or switching threads or connections cancels pending reads and releases open image previews.

Native skill attachments appear as a badge above the user message. A single skill opens its complete text directly. For several skills, expand the badge to see their names and recorded paths in attachment order, then select a name. The path labels use percent escapes for whitespace that browsers can collapse, invisible Unicode formatting characters such as zero-width spaces, and literal percent signs. When distinct paths for same-name skills differ only in Unicode normalization, such as alternate encodings of an accent, their labels also escape non-ASCII characters. Each skill reads its recorded absolute server path using the same 10 MiB limit and plain-text tab as **Open complete text**. Multiple skills can load independently. Read errors and blocked pop-ups appear by the selected skill. Switching threads or connections or leaving the source page cancels pending reads and closes their empty tabs. Completed tabs stay open.

Unit tests cover path and line resolution, external destinations, and WebP dimensions, animation and malformed data. Mocked Chrome covers local references in both message roles, line highlighting, opener isolation, downloads, `imageView` and cancellation. Chrome also decoded still and animated [libavif test images](https://github.com/AOMediaCodec/libavif/tree/main/tests/data). Native App Server, authenticated provider and remote deployment checks for this feature remain pending.

## Image attachments

Use **Attach images**, drop PNG or JPEG files onto the composer, or paste an image into the message field. Ordinary text paste still works. The file picker remains available when drag-and-drop or clipboard image data is unavailable. Selecting an image never submits the prompt.

| Limit | Value |
| --- | --- |
| Formats | Static PNG and JPEG |
| Maximum per image | 2 MiB and 12 megapixels |
| Maximum per draft | 4 images and 4 MiB of original bytes |
| Maximum across drafts and stashed messages in a tab | 24 MiB of original bytes |
| Historical inline preview | Up to 2 MiB and 12 megapixels per static PNG or JPEG |

The browser checks image bytes and dimensions before decoding, then verifies that the image decodes. The composer displays a compact preview and the original filename and size when available. Remove invalid files or dismiss a selection-overflow warning after reviewing the retained files. Pending or invalid attachments block sending and steering. The browser sends original image bytes in native base64 data URLs, adding roughly one third to image payload size. At the draft byte limit, images contribute up to about 5.34 MiB of encoded data plus URL prefixes, JSON framing and any prompt text. Codex may re-encode images internally before sending them to the configured provider.

**Send** and **Steer** support image-only and mixed inputs. The native input list contains the draft text when present, followed by the selected images in order. Steer targets the running turn ID. New turns retain the existing execution settings flow. Once the outgoing message is saved, the composer clears and accepts another draft. A successful acknowledgment releases the submitted attachments. A failed or unconfirmed send holds them for explicit recovery. See [Recover a submitted message](protocol.md#recover-a-submitted-message).

Images live in the current tab and survive switching threads, switching endpoints and reconnecting within the same page. A reload clears image data. A stashed message remembers that images were attached and prompts the user to reattach them after reload. Text and uploaded file references are saved independently for the stashed message and the current draft. The app sends inline image data as part of a turn without creating a host attachment file. Codex owns storage and retention of the acknowledged inputs in native history.

## History and limitations

Open an **Inline image** disclosure to view a supported native history image. The original filename may be absent from the native input. Server paths, native file IDs, skill references and mentions are displayed when the item supplies them. Local attachments and remote image URLs get an unavailable representation. A missing file leaves its reference visible. The app never follows a remote history URL or reads a historical server path automatically. A native fork retains the native inputs through its selected boundary and does not need an attachment copy operation.

## Command-assisted file operations

Directory listing, initial metadata and search use native filesystem and search RPCs. In 0.171.0, native file metadata lacks byte size, reads return an entire file and writes follow symlinks and overwrite. Phase 7B uses sandboxed `command/exec` with fixed browser-bundled Python source for operations that require bounded reads or non-overwriting creation. It uses the same connection and the configured App Server permissions.

Python 3.8 or later on Linux is required, with `/proc/self/fd` and Linux descriptor primitives. The connection checks Python and binary command streaming on first use and caches the result. **Recheck Python** in **Workspace files** reruns the session check. Browsing, search, path insertion and native inline images remain available when the probe fails. Windows and other platforms lack verified equivalent implementations.

| Operation | Limit and behavior |
| --- | --- |
| Text preview and copy | Up to 256 KiB of UTF-8. Source, Markdown, common config, log and tabular extensions and extensionless files are supported. `.md` and `.markdown` have a rendered preview and a source view. Invalid UTF-8 and binary controls produce an explanation. |
| Complete text copy | Available when the verified preview covers the entire file. Markdown files also offer complete text copy up to 10 MiB. Larger files offer **Copy visible preview** with a persistent truncation indicator. |
| Image preview | Static PNG and JPEG up to 5 MiB and 12 megapixels. Validated bytes and dimensions precede serialized raster decoding. HTML, SVG and other active formats receive metadata. |
| Download | Up to 10 MiB per file. The browser shows received bytes and saves a Blob only after it verifies completion, byte count and CRC-32. |
| General upload | Up to 10 MiB per file and four files or 20 MiB per draft. The tab can hold up to 32 pending browser files and 40 MiB of original pending bytes across drafts. Inline image limits are separate. |

Metadata includes byte size and modification time for paths supported by the command reader. Reads accept normalized absolute paths, reject symbolic links in any component, and open only regular files using inode-bound descriptors. Byte ranges are capped before data is transmitted. Early EOF inside an expected range or a change in the descriptor's size, modification time or change time invalidates the read. A read can return the inode it opened if the path is replaced after opening. Non-regular files and symlinks remain browsable through native metadata without content actions.

## General file attachments

Leave **Attachment directory** blank in **Connection Settings** to save files directly in the current thread’s working directory. The WebUI resolves the thread’s `cwd` when you select or drop files. The directory must already exist, belong to the App Server OS user and have mode `0700` or `0755`. If the thread has no valid Linux working directory, the attachment shows the reason. After setting a valid directory, select **Upload** on the retained attachment to start the transfer.

To use one destination for the connection, create an existing `0700` directory owned by the App Server OS user and enter its absolute path in **Connection Settings**. You can create a private directory under a trusted parent with `mkdir -m 700 /trusted/parent/codex-attachments`. A configured path takes priority, and upload failures are shown on the attachment.

For either destination, no ancestor, including the filesystem root, may be writable by group or others. Ancestors can have any owner. Their owners are trusted and can later change their directory's permissions. Symbolic links are rejected at every level, and the filesystem must support `O_TMPFILE` and hard-link publication through the process descriptor. The App Server sandbox must allow writes to the chosen destination and the thread’s tool environment must permit reads. For a server configured for workspace-write, a narrowly scoped writable root can point at a dedicated directory. Read-only policy can still support previews and downloads. The WebUI requests no sandbox override.

1. Choose files with **Attach files** or drop ordinary files into the composer to start uploading immediately. Each chip shows transfer progress and offers **Cancel**. Files are sent as bytes in acknowledged 64 KiB chunks, followed by the CRC-32 and explicit stdin closure. The attachment becomes ready when the server confirms publication and the receipt matches.
2. Send after the chips are ready. The prompt contains the uploaded file's JSON-quoted server path as ordinary text. The model can request a read of that path subject to the thread's permissions. General file chips currently block **Steer**. Existing inline image steering remains available.

The upload script writes an unnamed inode with mode `0600` and validates byte count and CRC-32. It checks that the destination still points to the open directory before publishing under a random prefix and sanitized filename suffix without overwriting. An incomplete transfer leaves no directory entry. Cancellation and connection loss stop sending and attempt native process termination. If publication raced with a lost acknowledgment, a complete file can remain on the host. Check the directory before submitting the file again. The UI never replays an upload or prompt.

Successful references are saved as lightweight endpoint- and thread-scoped metadata. After reload or reconnect, **Verify file** checks availability and compares the stored byte count and checksum before enabling Send. Unsupported files can be uploaded as opaque bytes. The app does not extract, parse or execute them. It leaves published files in place when a chip is removed, a turn is sent, a thread is archived, a project is deleted, or a conversation is forked. The host owner manages retention and disk capacity. A reference can outlive its file if the owner moves or removes it. A recognized historical upload path offers an explicit **Inspect uploaded file** action without automatic file reads.

## Deployment trust

Command-capable App Server endpoints expose the commands permitted by the server's configured policy and OS identity. The fixed WebUI scripts bound what the UI does. A direct RPC client can submit its own commands. With Origin validation disabled, another website can attempt a cross-site WebSocket connection from a reachable browser and invoke the same privileged RPCs. Tailnet access restrictions control which devices can connect, and the production Origin allowlist controls which browser origins may use that connection. Keep the existing authentication and Origin controls and reserve permissive rootless deployments for their documented private trust boundary. [Deployment and development](deployment.md)

See [native verification](protocol.md#phase-7b-verification) and the [roadmap](roadmap.md) for platform and deployment coverage.
