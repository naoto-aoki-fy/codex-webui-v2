# Using Codex WebUI

## Use the sidebar controls

Open **Sidebar options** with the **…** at the upper right of the sidebar. It contains **Search and Filters**, **New thread**, **Standby**, **Connection Status**, **Connection Settings**, and **Reconnect**. **Connection Status** shows whether the WebUI is connected, connecting, or disconnected. It does not start a connection.

Nothing is pinned by default. Use the pin button at the right of any row to add or remove its shortcut without running the action or closing the menu. Pinned controls appear between **Close threads** and **Sidebar options** in menu order and stay available in the menu. On narrow screens, swipe the pinned strip or Tab through it to reach every shortcut. The **…** stays at the right edge. Pins are display preferences saved in this browser. Use Enter or Space to open or close the menu, Tab to reach its actions and pins, and Escape to close it and return focus to **Sidebar options**.

To reload the displayed thread list, choose **Refresh list**, the first item under **Threads → List options (…)**. It is available while connected, including in search results and archived conversations.

## Find and manage threads

Open **…** in the conversation header or beside a sidebar thread to use the same menu: **Related threads**, **Rename**, **Pin / Unpin**, **Archive / Restore**, **Mark as read / Mark as unread**, then **Properties**. The header targets the displayed thread; a sidebar menu targets its own row without opening that conversation. Unavailable actions are disabled. Rename selects the current name. Archiving and replacing an existing section with a pin require confirmation. **Properties** opens thread details, including **Copy thread link**. If a change cannot be confirmed, the error names the action and thread. Check the refreshed state before retrying; your draft stays available. Failures stay separate for each thread. A successful retry from the menu or **Properties** clears that thread’s warning. **Archived conversations** opens stored history without restoring it. Use **Search threads** to search titles and previews or persisted user and assistant messages on the connected server.

Menus open beside the pressed **…** and adjust at screen edges. Use arrow keys and Enter to navigate, Escape to close and return focus to that **…**, or click outside to dismiss. On mobile, **Related threads** replaces the main menu; use **Back** or Left Arrow to return.

Conversation URLs use `#/thread/<threadId>` and work under a GitHub Pages repository path. A link opens the thread on the currently configured App Server. Open `#/` to return to the thread list. [Thread management and synchronization](protocol.md#thread-management)

## Choose a project and working directory

Use **New project** to register existing directories on the App Server host. Projects keep their server-defined order and can contain several roots. Start a thread from a project to preselect its first root, or use **New thread** to choose a project and working directory. Use **Browse directory** to list server directories, or enter an absolute path on the App Server host. The UI checks the directory using the server's filesystem API.

In **New thread**, opening a child or parent directory updates **Working directory on the App Server host** as soon as its listing loads. **Close directory browser** returns focus to the field. You can create the thread while the browser is open.

**Move to Project** in **Properties** changes the native assignment while preserving the thread’s working directory, history and pin. Deleting a project leaves its conversations and workspace files available. [Projects and workspace selection](protocol.md#projects-and-workspace-selection)

## Choose a provider and execution settings

Use **New thread** to choose a configured model provider, model and reasoning effort. One App Server connection can open conversations from several providers. The sidebar shows and filters by provider. **Connection Settings** shows the App Server default and offers a confirmed server-wide change when allowed. [Model providers](model-providers.md)

Open **+ → Execution settings** beside the message field to choose a server-advertised model, reasoning effort and collaboration mode. The **+** menu pairs each label with an icon. The checkmark to the right of **Plan mode** appears only when Plan mode is on. **Thread policies** shows **Changes for next turn** when edits are pending. Plan Mode and Fast appear when App Server advertises the relevant support. Settings and drafts are saved independently for each endpoint and thread. Automatic settings retain the thread’s native configuration. [Composer and execution settings](protocol.md#composer-and-execution-settings)

## Run and review a conversation

Open or resume a thread to send prompts, follow output, interrupt turns and respond to approvals. During a running turn, use **Steer** to send an additional instruction to that turn. The conversation’s question count and **Pending questions** in the sidebar open unanswered structured questions for the displayed thread. The thread list marks threads with unanswered questions as **Waiting for input**.

The conversation timeline renders Markdown in Codex replies, sent messages, Proposed plans, and Execution plan descriptions and steps. It shows reasoning summaries, command details and file diffs when App Server provides them.

Fenced `markdown` and `md` blocks display as previews after the closing fence arrives. The same controls work in saved history, Markdown files, lists and quotes. Choose **Source** to read the Markdown or **Preview** to see the rendered document. Copy in the header copies the original block text in either view. **Expand Markdown preview** opens the document full-screen. Press Escape or use **Close Markdown preview** to return to the block. The tab remembers your view for recently visited blocks.

Previews support tables, lists, quotes, code, formulas and diagrams. A Markdown fence inside another Markdown fence stays as source. Local links resolve from the conversation's working directory or, within a file preview, from that file's directory. An invalid diagram or formula keeps its source in place.

Complete `svg` fences can render as diagrams. Mermaid fences show source by default. Enable **Render Mermaid diagrams in conversations** under **Connection Settings → History & Attachments** to render them on demand in conversations and Markdown files. The browser remembers the preference. Turning it off cancels pending Mermaid renders and returns diagrams to source.

While a diagram fence is open or if rendering fails, the block shows its source. Choose **Source** or **Diagram** in the block header to switch views. **Enlarge diagram** opens a full-screen view that can scroll. Press Escape or use **Close enlarged diagram** to return. Copy in the header copies the original code, and **Copy response** copies the original Markdown.

Mermaid diagrams follow the system color scheme. Light mode uses Mermaid’s default colors, transparency and shadows. Dark mode uses a black canvas and adapts Mermaid’s default colors for contrast. Colors specified in the diagram source are preserved in both modes, including transparent colors. Pie, XY, radar and Gantt charts use the same theme policy as other diagrams. Journey, radar, mindmap and horizontal and vertical timeline diagrams can display as previews. Scroll wide Mermaid diagrams horizontally to read them at their original size.

SVGs keep their supplied colors. Switching an animated SVG to **Source** stops playback. When your OS requests reduced motion, an animated SVG starts as a still diagram. Choose **Play animation** to start it.

Use `\(x\)` or `$x$` for inline formulas and `\[x\]` or `$$x$$` for display formulas. Markdown files and reasoning summaries also render formulas as their closing delimiters arrive. Incomplete or unsupported formulas stay readable as LaTeX. The Copy buttons preserve the original Markdown and LaTeX, and wide formulas scroll horizontally within the view. Code, command output and diffs stay literal.

Formula rendering is on by default. Clear **Render math formulas in conversations** under **Connection Settings → History & Attachments** to show LaTeX source across the timeline and in Markdown files. The browser remembers this display preference.

Select a `.md` or `.markdown` file in **Workspace files** or through a conversation link to open its preview. A link such as `[Line 42](README.md:42)` opens **Source** and highlights the line if it falls within the preview. You can switch views, expand the file, and copy the original text. Previews show up to 256 KiB. Complete Markdown text can be copied or downloaded up to 10 MiB. `.mdx` files open as source text. [Workspace files and attachments](workspace-and-attachments.md#file-previews-in-conversations)

Historical messages show recorded item times and, where available, the recorded model and reasoning effort. Select a timestamp to inspect its full local date and time with milliseconds and the time zone. The WebUI can recover additional metadata using fixed read-only Python scripts on the App Server host. [Historical response metadata, host requirements and configuration](historical-response-metadata.md)

### Files, citations, and HTML in Codex replies

A deliverable card includes a filename, file type, and **Save**. Select a file or material link to preview text, Markdown, or images, or to save other file types such as PDF and Office documents. Repository-relative references such as `〖F:src/main.py†L10-L25〗` use the nearest Git root, with the thread working directory as the fallback. The preview displays the resolved path and indicates when part of a line range falls outside the preview. **Copy response** includes the original notation.

Numbered web citations open the source site. File citations open the matching file. Select a material name or unresolved badge to inspect its citation ID and the available details. Each reply numbers its citations in reading order.

An HTML visualization card shows the server path and flags files outside the working directory. Choose **Source** to inspect the complete HTML, **Copy** to copy it, or **Save** to download it. **Run** starts an interactive view once. **Expand** opens the same view full-screen and preserves its selections and inputs. Use Escape or **Return to conversation** to restore the inline view. **Stop** or **Source** ends execution. A disconnect, thread change, answer replacement, or Standby also ends the run.

Run only trusted HTML. The visualization can load external resources and send data through HTTP(S) and WebSocket requests, subject to browser and site policies. [HTML visualization deployment](deployment.md#html-visualizations)

## Edit a thread goal or its saved Markdown

Open **Thread goal** from the Goal summary, **Conversation actions → Properties** or the composer's **+** menu. The saved-text picker sits above **Objective**. Selecting a file leaves the Objective as it is.

- To fix a saved file, select it, choose **Edit file**, make the change, and choose **Save file**. Once the dialog confirms the save, choose **Close**. This does not apply any changes to the thread Goal.
- To reuse a saved file, select it and choose **Use text**. Confirm if it would replace a different unsaved Objective. The budget and status stay as they are. If the file has unsaved edits, save it before using its text.
- To keep the current Objective in a new Markdown file, choose **Save objective as new file…**, enter a filename and choose **Create file**. You can then choose **Close** without applying the Objective to the thread.

The file and Objective drafts stay separate while the dialog is open. Switching files or closing asks before discarding unsaved file edits. Use **Reload saved texts** to compare with the server version after a conflict. If a file write is unconfirmed, use **Reconnect** if needed, then **Reload saved texts** before trying another write.

Choose **Set goal** or **Set goal & Close** to apply the Objective, budget and status to the thread. Choose **Clear goal** to remove the current goal and its usage totals. After App Server confirms the clear, the dialog stays open, shows **No goal saved.** and hides **Clear goal**. If a Goal change is unconfirmed, use **Refresh goal** to check the server state before trying again. [Saved-text storage and protocol](protocol.md#saved-goal-texts)

## Open a subagent conversation

Open **… → Related threads** in the header or a sidebar row. Links appear in this order: **Back to parent**, **Source conversation**, then all non-archived descendant agents at the same level, with agent paths, status and available result excerpts. Only known parent and source targets appear. Descendants load for the thread whose menu you opened; known links remain usable while loading. Use **Retry loading related threads** after a failure. An empty successful list shows **No related threads.** Reopen the menu after reconnecting.

Select an agent in the list or open a launch, wait or activity event in the timeline and follow its agent link. A saved event can still open an archived child. **Back to parent** opens the immediate parent, including from a direct child link or a nested agent. Browser Back retraces the conversations you visited. Drafts and reading position are restored when you return.

The child view loads its own history. When direct input is unavailable, prompts, steering and stopping are disabled. Approvals and questions still belong to the conversation that requested them. [Subagent protocol and verification](protocol.md#subagent-conversations)

## Fork a conversation

Select **Fork** in the footer of a completed, interrupted or failed turn to open a separate native conversation with history through that turn. Select the latest completed turn to include all history through it. The action starts the fork immediately. Any live work, approvals and questions stay in the source conversation. The fork starts with its own empty draft. Its title uses the parent’s displayed title with a generation prefix such as `Fork: ` or `Fork[2]: `.

Progress appears at the top of the source conversation. A successful fork normally opens automatically. If it completes while you are on another conversation or **New thread**, a toast names the source and offers **Open fork** for 10 seconds. Hovering over the toast or focusing its controls pauses the countdown. Use the close button to dismiss it early. A new screen or connection destination also clears the toast. Creation or title save problems appear as warnings in the main pane and stay visible on that screen.

Forking copies conversation history only. Both conversations share the same working directory and current files. If the previous fork is unconfirmed, selecting **Fork** shows a warning in the conversation, even after a reload or in another tab. Check the thread list for the earlier fork. To create another with the history you selected, choose **Fork again**. After switching conversations, opening **New thread** or reconnecting, select **Fork** on the source to review the warning and get a fresh retry option.

Forking requires browser storage to record the attempt. If WebUI reports a storage error, allow local storage or free up space before selecting **Fork** again. [Native conversation forking](protocol.md#native-conversation-forking)

## Browse and attach files

From **+**, open **Workspace files** to browse or search the conversation’s server-side working directory, inspect metadata, copy paths or insert a path reference. The composer treats `@` as ordinary text. Use **Attach images**, drag-and-drop or paste to send PNG and JPEG images. Draft images stay in the current tab.

On supported Linux App Servers, **Workspace files** also offers bounded text and image previews, text copying and binary downloads. General files upload immediately when selected with **Attach files** or dropped into the composer. Sending the message includes their server path references. With **Attachment directory** blank in **Connection Settings**, uploads go directly into the current thread’s working directory. Set an existing private directory there to use it for every thread on that connection. These operations use sandboxed App Server commands and bundled scripts with Python 3.8 or newer on the host. [Workspace files, attachment limits and retention](workspace-and-attachments.md)

## Configure and use skills

Open **Conversation actions → Properties → Tools → Skills** for the thread’s working directory. To use the connected server’s default working directory, open **Connection Settings → Skills**, including before you open a thread. Expand a skill to see its description, scope, exact path and providing plugin. Use **Enable skill** or **Disable skill** to save the setting on the connected server for that path. Skills with the same name can have different settings. Available rows remain visible if some locations cannot be read.

In a created thread, open **+ → Add skills** and check one or more enabled skills. Type in the focused **Search skills** field to filter the thread’s skills by any part of their name, description, or path. Search ignores capitalization and spaces at the beginning or end of the query. Clear the field to see all enabled skills again. Selections stay checked while filtered out, the query stays in place through a refresh, and the field starts empty the next time you open the picker.

Close the picker to continue editing. Each selected path appears in the draft with its own **Remove** button. You can **Send** or **Steer** with skills alone or combine them with the usual text and attachments.

Skill selections stay with the draft for the current connection and thread, including after a reload or when you restore a failed or unconfirmed message. If a skill is disabled, re-enable it or remove it from the draft. If it is no longer listed, remove it before sending. For an unconfirmed submission, review the conversation before sending again. [Native skill settings and prompt inputs](protocol.md#skill-settings-and-prompt-inputs)
