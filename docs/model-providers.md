# Model providers

Connect WebUI to one Codex App Server 0.171.0. Configure the provider definitions, authentication and any catalog endpoints in App Server. WebUI uses the native provider list and shows the effective server default, including a default that has no explicit entry. Duplicate names include their IDs. Discovery describes configuration. A provider can still require authentication, have an empty catalog, or be blocked by managed requirements.

## Create and continue conversations

In **New thread**, choose the current server default or a configured provider. Choose a project and working directory as usual. The model picker loads the chosen provider's visible models and follows native pagination. It shows server descriptions and the catalog default. Choose a model explicitly to see its advertised reasoning options, including `none` when available. **Automatic** delegates model or effort resolution to App Server. Retry a failing catalog or refresh provider discovery. A removed browser preference stays visible until you choose an available provider or the server default.

A successful creation remembers your provider choice and any model and effort choices for that provider on this endpoint. **Server default** follows the effective default each time. Existing conversations retain the provider saved by App Server. Their execution settings are stored separately, with their own provider and catalog. Plan Mode requires an available model in that catalog. Fast requires both the provider's advertised priority tier and the thread's enabled Fast Mode feature. Model choice and execution settings do not move a conversation to another provider.

After creation, the WebUI shows the actual native conversation and reports any discrepancy in provider, explicit model or effort, workspace, or requested project. With **Server default**, another client can change the effective default between discovery and creation. Review the resulting conversation before sending. The UI leaves the new thread open for review.

Provider names appear in the sidebar and conversation header. The provider filter applies to Projects, the thread list, working-directory groups, Pinned, Archives, and title search before pagination. Message search spans all providers because `thread/search` has no provider filter. The sidebar includes recorded provider IDs from retrieved rows even if the definitions have been removed. Pending approvals and questions remain accessible while filtering.

## Change the server default

Open **Connection Settings**, review the effective default, and choose **Review default change**. Confirm only when you intend to change the App Server configuration for new default-routed work. The control follows the server's write capability. WebUI reads back the effective configuration before making the control available again. If a connection drops during the change, reconnect and review the effective value. An explicit provider choice in **New thread** does not change this setting.

## Unavailable providers

If App Server reports a missing provider or a managed-policy conflict, WebUI keeps the saved history readable and shows the recorded provider ID. Drafts and attachments are retained. Restore the provider on App Server or contact the administrator, then refresh providers. Interrupt and pending-request controls remain available when supported. App Server owns authentication and routing. WebUI neither manages credentials nor contacts provider URLs. Catalog failures can also require a server restart after host configuration changes.

Native forks retain the source provider. Historical response metadata remains based on recorded evidence. Portable Fork remains planned.

## Verification

The [native fixture](../tests/native/multi_provider.py) runs two distinct local Responses endpoints and catalogs with an overlapping model ID and different effort support. It checks credential isolation, native pagination, concurrent request routing over one WebSocket, the effective default change and CLI override precedence, source-provider forking, restart and read-only history after removal. Build with `npm run build`, then run `python3 -B tests/native/multi_provider.py /absolute/path/to/codex --browser` to also verify real inference routing from production Chrome and check browser frames and storage for fixture secrets.

Mocked Chrome and unit tests separately exercise provider selection, catalog isolation, missing-provider recovery, preference scoping, server-default confirmation and list filtering. Managed-policy rejection is covered with structured RPC fixtures. Acceptance against a deployed administrator policy, authenticated providers, Windows, and remote deployments remains pending. The existing native Phase 7B transfer fixture was blocked in this environment by nested bubblewrap socket-directory permissions. The mocked Chrome transfer suite passed.

Connection Settings displays each provider's native type and user-layer editability. For custom gateways it shows the reported authentication mode. Other provider types can omit an explicit authentication mode in the pinned list response. The browser retains only the display fields and does not retain environment variable names, credential paths, or provider URLs from this response.

## Connection-level capabilities

Expand **Provider capabilities** in **Connection Settings** to see whether the effective App Server provider reports image generation and web search support. The pinned `modelProvider/capabilities/read` request has no provider ID, so the flags appear as a single connection-wide set. Refresh the section after an external configuration change. Changing the default through WebUI invalidates the displayed result and requires a fresh read.

The Phase 9B loopback fixture verified native responses for the OpenAI and Amazon Bedrock defaults without making inference requests. Mocked Chrome verified the lazy read, independent display of both flags and the unsupported response. Authenticated execution of image generation and web search and provider-by-provider queries remain outside this verification. See the [Phase 9B protocol notes](protocol.md#phase-9b-tool-browsing-and-background-processes).
