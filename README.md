# Codex WebUI

The WebUI runs in your browser. The Codex App Server that you start yourself handles conversations and command execution.

## 1. Choose a frontend

### GitHub Pages

Open the published WebUI in your browser. Cloudflare Pages is under consideration.

### Serve the release version on localhost

1. Download `codex-webui.zip` or `codex-webui.tar.gz` from GitHub Releases and extract it. The archive contains `index.html` at its root.
2. In the directory containing `index.html`, run the following command.

   ```sh
   python3 -m http.server 8000 --bind 127.0.0.1
   ```

3. In your browser, open port `8000` on `127.0.0.1`.

### Build from source

1. Download and extract the repository.
2. With Node.js 24.x, run these commands from the repository root.

   ```sh
   npm ci
   npm run build
   ```

3. Run the same Python server command from the generated `dist/` directory and open local port `8000` in your browser.

## 2. Start the App Server

Use Codex CLI **0.171.0** and start the App Server with the following command.

```sh
codex app-server --listen ws://127.0.0.1:4500
```

Set up Nginx or a similar proxy to receive WebSocket connections from the browser. Configure it to verify that the request's `Origin` matches the frontend you opened. The proxy then removes the `Origin` header and forwards the connection to the App Server.

Follow the deployment guide for [GitHub Pages with Tailscale Serve](docs/deployment.md#github-pages-with-tailscale-serve) or a [frontend served on localhost](docs/deployment.md#proxy-for-a-localhost-frontend).

## 3. Set up the first connection

1. In the WebUI, open **Connection Settings** and enter the proxy's WebSocket URL in **WebSocket URL**. Use an address reachable from your browser. For GitHub Pages, use `wss://`. The Nginx examples use the path `/codex/ws`.
2. Select **Save and Connect**.
3. When the **Threads** list finishes loading, setup is complete.

## Documentation

- [Usage guide](docs/usage.md) covers threads, projects, execution settings and files.
- [Development and deployment guide](docs/deployment.md) covers local development, testing, Nginx and Tailscale.
- [Architecture](docs/architecture.md), [App Server protocol](docs/protocol.md), [product requirements](docs/product-requirements.md) and [roadmap](docs/roadmap.md) describe the implementation and its status.
