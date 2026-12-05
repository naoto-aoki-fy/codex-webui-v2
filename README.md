# Codex WebUI

Choose a setup based on where the browser loads the WebUI.

## When using a published WebUI such as GitHub Pages

To try the WebUI without an App Server, open **Sidebar options (…) → Connection Settings** and select **Try demo**, even if the connection has failed. This opens the demo in the same tab without saving edits to the settings fields. You can also append `?demo=1` to the site URL, for example `https://<owner>.github.io/<repo>/?demo=1`. The same query works on a self-hosted URL.

Browse the two sample conversations and press **Send** in **Investigating Test Failures** to play the scripted answer. You can switch conversations and return to the answer in the same tab. **Restart demo** or a reload starts over. Select **Exit demo** next to **Restart demo** from either sample to return to the normal WebUI with your saved connection settings. **Try demo** and **Exit demo** preserve the site path, other query parameters and the original conversation hash, so selecting another sample still lets you return to the original conversation URL. **Exit demo** also works from a direct `?demo=1` link. Your connection settings and drafts stay separate.

Open the published WebUI URL in your browser. On the App Server host, Nginx serves as a WebSocket-only proxy for `/codex/ws`. [Connect a published WebUI](docs/deployment.md#connect-a-published-webui-with-nginx)

With the URL field blank, **Connection Settings** opens once if the initial same-origin WebSocket fails after fallback. You can also open it from **Sidebar options**. Opening it first preserves your edits and prevents another automatic opening on that page. Enter `wss://<connection-host>/codex/ws` in **WebSocket URL**, then select **Save and Connect**. The browser uses the saved URL on reload, including an explicitly saved same-origin URL.

## When distributing the WebUI yourself

Use Nginx to serve the WebUI files and forward `/codex/ws` on the same host to Codex App Server. Open the Nginx URL in your browser. The example URLs are `http://127.0.0.1:5901` for a trusted local setup and `https://codex.example.com` for production. [Set up a self-hosted WebUI](docs/deployment.md#self-host-the-webui-with-nginx)

Leave **WebSocket URL** blank in **Connection Settings** to use the same-origin connection. If the field already contains a saved URL, clear it and select **Save and Connect**.
