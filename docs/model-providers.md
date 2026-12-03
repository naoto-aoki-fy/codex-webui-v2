# Model providers

Connect WebUI to one Codex App Server 0.171.0. Configure the provider definitions, authentication and any catalog endpoints in App Server. WebUI uses the native provider list and shows the effective server default, including a default that has no explicit entry. Duplicate names include their IDs. Discovery describes configuration. A provider can still require authentication, have an empty catalog, or be blocked by managed requirements.

## Create and continue conversations

In **New thread**, choose **Model Provider** below **Project** in the body. At widths of 767 px or less, expand **Thread settings** to see both fields. **Working directory** remains visible when settings are collapsed. The provider choices open below the button and scroll with the settings when the list is long. A choice such as **OpenAI (default)** follows the App Server default, while **OpenAI** selects that provider explicitly. If the default name is unavailable, the picker shows **Server default**. The Composer's model picker loads the chosen provider's visible models and follows native pagination. **Catalog default** identifies the `isDefault` model from that provider's catalog. **Automatic** delegates model selection to App Server. An explicit model can be selected for this creation or restored from a previous successful creation in this browser.

Choose a model explicitly to see its reasoning efforts. The picker refreshes its choices when you change providers or models. **Automatic** leaves effort out of the creation request so App Server resolves it. Effort annotations use the catalog's advertised model default, such as **medium (default)**. Selecting a listed effort sends its value explicitly. If the catalog default is `none`, its selectable entry is labeled **none**.

Provider choices, explicit models and reasoning efforts are validated against current discovery and the selected provider's catalog. Loading, retrieval failures and removed choices are shown separately. A removed browser preference stays visible so you can choose an available option or use the server default or **Automatic** where available. The catalog default and browser preference have separate labels. Reading or editing a per-provider server configuration value is deferred because pinned `config/read` reads the full configuration and generic writes cannot verify the effective value for one provider.

A successful creation remembers your provider choice and any model and effort choices for that provider on this endpoint. **Server default** follows the effective default each time. Existing conversations retain the provider saved by App Server. Their execution settings are stored separately, with their own provider and catalog. Plan Mode requires an available model in that catalog. Fast requires both the provider's advertised priority tier and the thread's enabled Fast Mode feature. Model choice and execution settings do not move a conversation to another provider.

After creation, the WebUI shows the actual native conversation and reports any discrepancy in provider, explicit model or effort, workspace, or requested project. With **Server default**, another client can change the effective default between discovery and creation. Review the resulting conversation before sending. The UI leaves the new thread open for review.

Provider names appear in the sidebar and conversation header. The provider filter applies to Projects, the thread list, working-directory groups, Pinned, Archives, and title search before pagination. Message search spans all providers because `thread/search` has no provider filter. The sidebar includes recorded provider IDs from retrieved rows even if the definitions have been removed. Pending approvals and questions remain accessible while filtering.

## Change the server default

Open **Connection Settings**, review the effective default, and choose **Review default change**. The preview shows the current and proposed provider side by side with their names and IDs. The change applies to new default-routed conversations. The control follows the server's write capability and requires a current list and connection at confirmation. WebUI reads back the effective default after the write. If a connection drops during the change, reconnect and review the effective value. An explicit provider choice in **New thread** applies to that conversation.

## Provider details and authentication

Connection Settings displays each provider's native type and its editability in the App Server user configuration layer. Editability describes the server configuration. WebUI offers the separate default-routing action. A displayable HTTP(S) endpoint appears as a plain-text origin. URLs with credentials, malformed URLs and unreported URLs are omitted. WebUI retains only the origin from an accepted URL. The list schema does not report communication specifications.

For custom gateways, an explicit `none` means **No authentication required**. An environment variable or external configuration identifies the method, with status shown as **Unknown**. Other providers and unrecognized methods have unknown status. The browser excludes environment variable names and credential paths from these rows.

Expand **Account** to read the connection's reported account type and login status. ChatGPT details include the reported plan. An absent account appears as **Unauthenticated** when App Server requires OpenAI authentication and as **No account reported** otherwise. Retrieval failures have their own state. These readings apply to the connection and never supply per-provider status. Account updates invalidate both Account and Rate limits. Open sections request fresh data, and closed sections read it on expansion. Reconnect discards data from the old connection.

Turn errors use fixed messages for authentication, permissions, limits and communication failures when supported structured information is available. Login cancellation is deferred because WebUI does not own an in-progress login target. The pinned turn error shape cannot establish credential expiration.

## Unavailable providers

If App Server reports a missing provider or a managed-policy conflict, WebUI keeps the saved history readable and shows the recorded provider ID. Drafts and attachments are retained. Restore the provider on App Server or contact the administrator, then refresh providers. Interrupt and pending-request controls remain available when supported. App Server owns authentication and routing. WebUI neither manages credentials nor contacts provider URLs. Catalog failures can also require a server restart after host configuration changes.

Native forks retain the source provider. Historical response metadata remains based on recorded evidence. Portable Fork remains planned.

## Verification

The [native fixture](../tests/native/multi_provider.py) runs two distinct local Responses endpoints and catalogs with an overlapping model ID and different effort support. It checks credential isolation, native pagination, concurrent request routing over one WebSocket, the effective default change and CLI override precedence, source-provider forking, restart and read-only history after removal. Build with `npm run build`, then run `python3 -B tests/native/multi_provider.py /absolute/path/to/codex --browser` to also verify real inference routing from production Chrome and check browser frames and storage for fixture secrets.

Mocked Chrome and unit tests separately exercise provider selection, catalog isolation, missing-provider recovery, preference scoping, server-default confirmation and list filtering. Managed-policy rejection is covered with structured RPC fixtures. Acceptance against a deployed administrator policy, authenticated providers, Windows, and remote deployments remains pending. The existing native Phase 7B transfer fixture was blocked in this environment by nested bubblewrap socket-directory permissions. The mocked Chrome transfer suite passed.

Mocked Chrome opens the new-thread effort menu, checks its labels after switching models and providers, and inspects the requests from the first Send. Automatic omits the effort override, and **medium (default)** and **none** send their explicit values on `thread/start`. The first turn uses the server-confirmed effort. A unit regression covers legacy saved Automatic when the server returns an effort different from the catalog default. Type checking, the unit suite, the mocked Chrome suite and the production build passed.

Mocked Chrome verified the Model Provider controls in the New thread body at 1280, 767 and 320 px. It checked keyboard selection and focus restoration, scrolling a long list within settings, preserving the selected provider across collapse and expansion, and the Composer's Create, Model, Reasoning effort and Send focus order. On `thread/start` the default selection omitted the provider override and the explicit selection sent its ID.

Phase 10 unit and mocked Chrome coverage exercises safe origin projection, the default change preview, cancellation, disconnect and read-back, catalog selection, connection-scoped account status, and stale Account and Rate limits reads. The pinned loopback fixtures use disposable configuration and local providers. Account changes on a real authenticated connection, credential expiration, and deployment acceptance remain pending.

## Connection-level capabilities

Expand **Provider capabilities** in **Connection Settings** to see whether the effective App Server provider reports image generation and web search support. The pinned `modelProvider/capabilities/read` request has no provider ID, so the flags appear as a single connection-wide set. Refresh the section after an external configuration change. Changing the default through WebUI invalidates the displayed result and requires a fresh read.

The Phase 9B loopback fixture verified native responses for the OpenAI and Amazon Bedrock defaults without making inference requests. Mocked Chrome verified the lazy read, independent display of both flags and the unsupported response. Authenticated execution of image generation and web search and provider-by-provider queries remain outside this verification. See the [Phase 9B protocol notes](protocol.md#phase-9b-tool-browsing-and-background-processes).
