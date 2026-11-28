# Development and deployment

## App Server

Run Codex CLI **0.171.0** with the account, provider, workspace permissions and approval policy appropriate for the deployment. Codex owns its home and session storage. Start the server independently of the WebUI.

```sh
codex --version
codex app-server --listen ws://127.0.0.1:4500
```

Use an absolute workspace path on the App Server host in the New thread dialog. The UI checks the directory using the server's filesystem API.

## Nginx

Build with `npm run build` and copy `dist/` to Nginx's document root. Start with the [example configuration](../deploy/nginx.conf.example) and substitute the hostname, certificates, document root and authentication configuration. Configure the MIME types include in your Nginx `http` block. Validate the config with `nginx -t` before reloading.

Access to the App Server exposes the conversation history and workspace actions available to its OS user. The example uses TLS, HTTP Basic authentication, and an exact Origin allowlist on the upgrade endpoint. Use a dedicated trusted origin and adapt authentication and access control for your environment. The browser connects to its own origin at `/codex/ws`. Nginx checks the browser Origin, removes that header for Codex 0.171.0, and forwards WebSocket frames unchanged. The sample proxies to an unauthenticated Codex listener on loopback. A separate App Server host requires a protected upstream and its own native WebSocket authentication. [Nginx WebSocket proxying](https://nginx.org/en/docs/http/websocket.html) · [Codex 0.171.0 WebSocket transport](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server-transport/src/transport/websocket.rs)

## Local development

Use the supported Node versions in `package.json`. Start Vite with `npm run dev`. For live development, use the same Nginx example and temporarily proxy the site location to Vite, keeping the dedicated `/codex/ws` location. Visit the Nginx HTTPS URL.

```nginx
location / {
    proxy_pass http://127.0.0.1:5173;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
```

For automated checks, use `npm run typecheck`, `npm test`, `npm run test:browser` and `npm run build`. Playwright uses an existing stable Google Chrome installation via its `chrome` channel and intercepts browser WebSockets. It starts Vite automatically. No Codex account or Nginx configuration is needed for those tests.
