# Development and deployment

## App Server

Run Codex CLI **0.171.0** with the account, provider, workspace permissions and approval policy appropriate for the deployment. Codex owns its home and session storage. Start the server independently of the WebUI.

```sh
codex --version
codex app-server --listen ws://127.0.0.1:4500
```

## Connect a published WebUI with Nginx

Start here if you already have a published WebUI URL, such as a GitHub Pages site. The published host serves the frontend over HTTPS. The browser connects separately to Tailscale Serve over WSS. Serve terminates TLS and passes the upgrade to WebSocket-only Nginx on `127.0.0.1:5902`. Nginx checks the request and forwards `/codex/ws` to `/` on App Server at `127.0.0.1:4500`. [Publish the WebUI yourself on GitHub Pages](#publish-the-webui-to-github-pages)

Allowlisting an Origin trusts all content served with that scheme, host and port. Use a dedicated published Origin if other projects on the same host are outside your trust boundary. Endpoint preferences and drafts live in browser storage for that Origin. Keep credentials out of endpoint URLs, drafts and shared diagnostics.

### Configure the PC

1. Start the [App Server](#app-server) bound to `127.0.0.1:4500`.
2. Use the existing WebSocket-only template. Run the commands below from the repository root, or place the downloaded template at `deploy/nginx.pages.conf.example` in your setup directory. Copy it to the separate runtime directory before editing. [Pages Nginx template](../deploy/nginx.pages.conf.example)

   Replace `https://username.github.io` in the copy with the exact Origin of the published page, including the scheme and any non-default port. For `https://username.github.io/codex-webui-v2/`, use `https://username.github.io`. Keep the listener on loopback. Nginx returns HTTP 403 for a missing or different Origin or a request without a WebSocket upgrade. It removes the Origin header before forwarding a verified upgrade to Codex.

   ```sh
   mkdir -p .nginx/pages/logs .nginx/pages/tmp
   cp -n deploy/nginx.pages.conf.example .nginx/pages/nginx.conf
   # Edit .nginx/pages/nginx.conf before continuing.
   nginx -p "$PWD/.nginx/pages/" -c nginx.conf -e stderr -t
   nginx -p "$PWD/.nginx/pages/" -c nginx.conf -e stderr
   ```

3. **Optional.** If needed, update your tailnet policy so that only approved client devices can reach the PC on TCP port `443`. [Tailscale access control](https://tailscale.com/docs/features/access-control)

4. On the PC, enable MagicDNS and HTTPS for Serve and check for existing mappings at the HTTPS root. Use Tailscale Serve for tailnet-only access. [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)

   ```sh
   tailscale serve status
   tailscale serve --bg http://127.0.0.1:5902
   tailscale serve status
   ```

5. Take the hostname from the displayed HTTPS URL. For example, `https://pc.example-tailnet.ts.net` becomes `wss://pc.example-tailnet.ts.net/codex/ws`.

### Verify the published WebUI connection

1. Connect an approved client device to Tailscale. To verify the permission prompt, open the published HTTPS WebUI URL in a fresh browser profile with no permission already saved for the site.
2. Open **Connection Settings** and enter the Serve URL in **WebSocket URL**, such as `wss://pc.example-tailnet.ts.net/codex/ws`. Select **Save and Connect**. When the tab shows **Please allow access to the local network when your browser prompts you**, allow access if the browser prompts. The browser controls whether a prompt is needed.
3. Confirm that Settings closes, **Connected** appears after App Server initializes, and **Threads** shows the App Server's conversations. In the submitting tab's **Network → WS** panel, verify that the test reaches HTTP 101, closes immediately and sends no messages. Inspect the SharedWorker separately for the actual `initialize` request. Reload and open a second tab in the same profile to verify that the saved connection works without another test socket and that the tabs share the worker connection.
4. From an approved device, request an upgrade with a different Origin and verify HTTP 403. Replace the hostname in this command with your Serve hostname.

   ```sh
   curl --http1.1 -i --max-time 3 \
     -H 'Connection: Upgrade' \
     -H 'Upgrade: websocket' \
     -H 'Sec-WebSocket-Version: 13' \
     -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
     -H 'Origin: https://unapproved.example' \
     https://pc.example-tailnet.ts.net/codex/ws
   ```

If the browser connection fails, check that the client belongs to the correct tailnet and can reach the PC on TCP `443`. Compare the WebSocket request's Origin in the browser's Network panel with the configured value. Check `.nginx/pages/logs/access.log` for a 403. A 502 points to the loopback App Server listener. Review the browser and device's local network access settings if needed. [Chrome Local Network Access](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)

## Self-host the WebUI with Nginx

Nginx serves the WebUI files and forwards the same-origin `/codex/ws` upgrade to App Server. Use rootless Nginx for a trusted local or private setup. For production, use the TLS, authentication and Origin checks in the production configuration.

### Prepare the WebUI and start App Server

- **Release.** Download `codex-webui.zip` or `codex-webui.tar.gz` from GitHub Releases. Extract its contents into `dist/` in your setup directory. Confirm that `dist/index.html`, `dist/assets/` and `dist/icons/` exist, alongside the other files in the archive. In a release-only setup directory, save the linked Nginx template under `deploy/` using its original filename if you follow the rootless commands below.
- **Source.** From the repository root, run the following commands with a [supported Node.js version](#automated-checks). The build creates the same `dist/` layout.

  ```sh
  npm ci
  npm run build
  ```

Start the [App Server](#app-server) on `127.0.0.1:4500` and keep it running. Then validate and start one of the Nginx configurations below.

### Rootless Nginx

The standalone template runs a dedicated Nginx process as your normal user. It serves `dist/` from the setup directory and uses `.nginx/` for configuration, the PID and lock paths, logs, and temporary files. It requires no system Nginx service or changes to `/etc/nginx/`. [Rootless Nginx template](../deploy/nginx.rootless.conf.example)

Use this option only in explicitly trusted development or private environments. The template has no authentication or Origin allowlist. It strips the browser's `Origin`, `Authorization`, and `Cookie` headers from the upstream handshake, so the same deployment works across addresses and hostnames. The browser connects to its own origin at `/codex/ws`, and Nginx upgrades the connection to `ws://127.0.0.1:4500/` and forwards the WebSocket frames unchanged. Keep the independently running [App Server](#app-server) bound to loopback.

Without Origin validation, a page on another site can attempt to use a reachable browser's connection to open the WebSocket. A successful cross-site WebSocket hijack can expose conversation history and let the page invoke workspace actions with the App Server user's permissions. Tailscale access controls restrict which devices and users can connect, but they do not establish which websites those users' browsers can trust. This risk also applies to browsers on the loopback host. For deployments that require browser-origin validation and authentication, use the [production configuration](#production-nginx).

Run the following from the setup directory containing `dist/` and `deploy/` with Nginx 1.19.5 or later. The copy preserves any existing local configuration.

```sh
mkdir -p .nginx/logs \
         .nginx/tmp/client_body \
         .nginx/tmp/proxy \
         .nginx/tmp/fastcgi \
         .nginx/tmp/uwsgi \
         .nginx/tmp/scgi

cp -n deploy/nginx.rootless.conf.example .nginx/nginx.conf
nginx -p "$PWD/.nginx/" -c nginx.conf -e stderr -t
```

Start Nginx in the foreground. The prefix makes `root ../dist` resolve to the prepared static files, even when the packaged Nginx has system-wide defaults.

```sh
nginx -p "$PWD/.nginx/" \
  -c nginx.conf \
  -e stderr \
  -g 'daemon off;'
```

To run in the background instead, start Nginx without the foreground directive. Use either startup command once per instance.

```sh
nginx -p "$PWD/.nginx/" -c nginx.conf -e stderr
```

Run the following from the setup directory as the same user. A reload or graceful shutdown lets existing connections drain, so open WebSockets can keep old workers running until the connections close.

```sh
# Validate and reload after editing .nginx/nginx.conf
nginx -p "$PWD/.nginx/" -c nginx.conf -e stderr -t &&
  nginx -p "$PWD/.nginx/" -c nginx.conf -e stderr -s reload

# Graceful shutdown
nginx -p "$PWD/.nginx/" -c nginx.conf -e stderr -s quit

# Immediate shutdown
nginx -p "$PWD/.nginx/" -c nginx.conf -e stderr -s stop

# Follow logs
tail -f .nginx/logs/error.log .nginx/logs/access.log
```

### Production Nginx

1. Copy the prepared `dist/` contents to `/srv/codex-webui/dist/`, the example document root. If you use a different directory, update the Nginx `root` and grant the Nginx worker read access.
2. Include the production example inside the system Nginx `http` block. Set the server hostname, TLS certificate and key, exact browser Origin in the allowlist, and password file for HTTP Basic authentication. The example listens on HTTPS port `443`. Make sure the `http` block includes your installation's MIME types, commonly `/etc/nginx/mime.types`. [Production Nginx configuration](../deploy/nginx.conf.example)
3. Validate the configuration with `sudo nginx -t`. On a systemd host, run `sudo systemctl start nginx` if the service is stopped or `sudo systemctl reload nginx` if it is running.

Access to the App Server exposes the conversation history and workspace actions available to its OS user. The example uses TLS, HTTP Basic authentication, and an exact Origin allowlist on the upgrade endpoint. Use a dedicated trusted origin and adapt authentication and access control for your environment. The browser connects to its own origin at `/codex/ws`. Nginx checks the browser Origin, removes that header for Codex 0.171.0, and forwards WebSocket frames unchanged. The sample proxies to an unauthenticated Codex listener on loopback. A separate App Server host requires a protected upstream and its own native WebSocket authentication. [Nginx WebSocket proxying](https://nginx.org/en/docs/http/websocket.html) · [Codex 0.171.0 WebSocket transport](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server-transport/src/transport/websocket.rs)

### Verify the self-hosted connection

1. Open `http://127.0.0.1:5901` on the rootless host or your production HTTPS URL, such as `https://codex.example.com`. Sign in when the production proxy prompts for credentials.
2. In **Connection Settings**, leave **WebSocket URL** blank. If a saved URL is present, clear it and select **Save and Connect**. On an initial failure to open the default WebSocket after fallback, the WebUI opens Connection Settings once.
3. Reload with the browser's Network panel open. Confirm that the page and JavaScript and CSS under `assets/` load successfully with their expected MIME types. Under **WS**, check that the successful `/codex/ws` upgrade uses the page's hostname and port and returns HTTP 101. The browser uses `ws://` for HTTP pages and `wss://` for HTTPS pages.
4. Confirm **Connected** and that **Threads** shows the App Server's thread list. If the server has saved threads, open one to check that its history loads.

## Publish the WebUI to GitHub Pages

1. For the first deployment, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**. [GitHub Pages publishing sources](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
2. Push to `main` to trigger **Deploy WebUI to GitHub Pages**. For a manual deployment, open the same workflow, select **Run workflow**, and choose `main`. Both triggers check out the selected commit, set up Node.js 24, install locked dependencies with `npm ci`, build with `npm exec -- vite build`, upload `dist/`, and deploy it to Pages.
3. Open the public URL shown in the successful Actions run's `github-pages` deployment. Confirm that the WebUI appears, then reload with the browser's Network panel open and check that the JavaScript and CSS requests return HTTP 200. Vite's relative asset URLs resolve under the repository path, for example `/codex-webui-v2/`.

Follow the [published WebUI connection steps](#connect-a-published-webui-with-nginx) with the deployed page URL.

## Verify Cloudflare Pages caching

Serve `dist/` at the domain root. Vite copies `public/_headers` into the build, and Cloudflare Pages applies its one-year immutable browser cache policy only to `/assets/*` and `/icons/*`. Those trees contain individually hashed files and the two content-hashed library directories. [Cloudflare Pages custom headers](https://developers.cloudflare.com/pages/configuration/headers/)

On the deployed preview, check for `Cache-Control: public, max-age=31536000, immutable` on a JavaScript chunk, an icon, and one file from each hashed library directory. The page and `/THIRD-PARTY-NOTICES.txt` use Pages' default revalidation. Send each of their `ETag` values back in an `If-None-Match` request and expect `304 Not Modified`. [Cloudflare Pages caching behavior](https://developers.cloudflare.com/pages/configuration/serving-pages/)

## Tailscale access

Add the host's Tailscale IP to the Nginx listeners only when connecting directly over HTTP from the tailnet. With Tailscale Serve, use the default `listen 127.0.0.1:5901;` regardless of which port Serve exposes to the tailnet.

**Direct HTTP over Tailscale.** On the host, run `tailscale ip -4` to find its Tailscale IPv4 address. Add a second listener in the same `server` block of `.nginx/nginx.conf`, replacing the example IP with yours.

```nginx
listen 127.0.0.1:5901;
listen 100.101.102.103:5901;
```

Validate and reload, then open `http://100.101.102.103:5901/` with the actual address from an authorized tailnet device. You can also use the host's MagicDNS name if it resolves to a listening address. Restrict access to TCP port `5901` on the host to authorized devices and users in the tailnet policy.

**HTTPS through Tailscale Serve.** Use an existing Tailscale setup with MagicDNS and HTTPS enabled and an account authorized to manage Serve on the host. On Linux this can be an already configured Tailscale operator. In **Connection Settings**, leave **WebSocket URL** blank so the WebUI connects to `/codex/ws` over WSS on the page's host and port. [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) · [Linux operator permissions](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)

**Standard Serve HTTPS on port `443`.** Run `tailscale serve status` first to check whether Serve already uses port `443`. If it is free, run the following commands.

```sh
tailscale serve --bg http://127.0.0.1:5901
tailscale serve status
```

Open `https://<host>.<tailnet>.ts.net/` from an authorized tailnet device, using the hostname shown by Serve. Serve terminates TLS and proxies HTTP and WebSocket upgrades to Nginx at `127.0.0.1:5901`. Allow the intended clients to reach the host on TCP port `443` in the tailnet policy. [Tailscale Serve CLI](https://tailscale.com/docs/reference/tailscale-cli/serve)

**Serve HTTPS on port `5901` alongside an existing `443` configuration.** Run `tailscale serve status` first and confirm that port `5901` is free in Serve. Then configure a TLS-terminated TCP forwarder to the same loopback listener.

```sh
tailscale serve --bg --tls-terminated-tcp=5901 tcp://127.0.0.1:5901
tailscale serve status
```

Open `https://<host>.<tailnet>.ts.net:5901/` from an authorized tailnet device. Serve terminates TLS and forwards the connection to Nginx at `127.0.0.1:5901`. The default WebSocket endpoint is `wss://<host>.<tailnet>.ts.net:5901/codex/ws`. Allow the intended clients to reach the host on TCP port `5901` in the tailnet policy. [Tailscale Serve CLI](https://tailscale.com/docs/reference/tailscale-cli/serve)

Live Tailscale Serve connectivity remains unverified for both HTTPS examples.

## Live development with Vite

After installing the project's dependencies, run Vite in a separate terminal from the repository root.

```sh
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Add this map inside the `http` block of `.nginx/nginx.conf`, outside the `server` block.

```nginx
map $http_upgrade $vite_connection_upgrade {
    default upgrade;
    ''      close;
}
```

Replace only the `location /` block with the Vite proxy. Keep the exact `location = /codex/ws` block for the App Server, so both WebSockets use the origin where you opened the WebUI.

```nginx
location / {
    proxy_pass http://127.0.0.1:5173;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $vite_connection_upgrade;
    proxy_read_timeout 3600s;
}
```

Validate and reload Nginx, then continue using port `5901` directly or the Tailscale Serve HTTPS URL in front of it. Vite's HMR client normally derives its WebSocket scheme, hostname, and port from the URL it was loaded through. If Vite rejects the MagicDNS or Serve hostname, restart it with that exact hostname allowed, without a scheme or port. For multiple names, list each explicitly in `server.allowedHosts` in your local Vite config. [Vite server options](https://vite.dev/config/server-options.html#server-allowedhosts)

```sh
__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=host.example-tailnet.ts.net \
  npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

If a local Vite config overrides the HMR address, remove that override to let the client use the page's address. If you set `server.ws.clientPort` explicitly, use the port visible to the browser. Use `5901` for direct HTTP, `443` for the standard Serve HTTPS example, or `5901` for Serve HTTPS alongside an existing `443` configuration. Set `server.ws.protocol: 'wss'` for HTTPS if the scheme also needs an override. Keep Vite and its HMR listener on loopback. Restore the template's `location /` and remove the map to return to serving `dist/`. [Vite WebSocket options](https://vite.dev/config/server-options.html#server-ws)

## Shared browser connection

Tabs on the same WebUI build and in the same browser sharing context use a SharedWorker to share a WebSocket for each normalized App Server URL. **Reconnect** replaces the connection for the tabs on that URL. Reloading or switching destinations affects that tab's participation. The last tab leaving a destination closes its socket. A blocked or unsupported SharedWorker uses a WebSocket from each tab.

With SharedWorker support, **Save and Connect** first tests a different-origin URL from the submitting tab unless it is already connected to that destination. The test uses the selected compression preference and retries without subprotocols if the older server rejects the upgrade. It closes on `open` without sending RPCs. The worker then starts or joins the real connection. Startup, reload, tab return, **Reconnect**, and same-origin settings saves do not use the tab test.

If the test fails or reaches its 60-second deadline, the dialog keeps the entered values. Check the WebSocket URL, whether App Server is running, and the WebUI site's browser permissions. Select **Save and Connect** again to retry, even if the URL was already saved. **Cancel**, Escape, or leaving the page closes an in-flight test without saving. An existing connection and draft are left alone while another destination is tested.

Publish the entire `dist/` directory, including the worker JavaScript in `assets/` and the content-hashed images in `icons/`. Deploy the HTML and these directories from the same build. The worker URL resolves under the same deployment subpath as the page. Serve the worker with the JavaScript MIME type. If a Content Security Policy restricts workers, allow the page origin in `worker-src`. If the page has a restrictive `connect-src`, allow the App Server URL there so the tab test can open it. If the worker response has its own CSP, allow the App Server URL and the codec CDN in its `connect-src` as applicable. Both sockets use the same native WebSocket URL and browser Origin, so the existing proxy Origin and authentication settings apply.

## WebSocket compression

**Use zstd compression when available** is enabled by default in **Connection Settings**. To use text from the first connection attempt, clear the checkbox below **WebSocket URL** and select **Save and Connect**. The next physical connection opens without a subprotocol offer and skips loading the codec. When another tab is using the existing socket, saving keeps that socket active with its current protocol. **Connection diagnostics** reports the negotiated protocol. The preference is saved separately for each URL, including the default same-origin connection. Select **Cancel** to discard edits. To restore automatic negotiation and text fallback, select the checkbox and save.

When App Server selects compression, the browser needs HTTPS access to `cdn.jsdelivr.net` to load the integrity-pinned codec. A deployment that restricts outgoing requests through CSP needs that origin in `connect-src` for compression. Browser policies that block the download or codec startup cause a text retry. Building the static site requires only the npm dependencies from the lockfile.

1. Start or restart App Server 0.171.0 with compression enabled.

   ```sh
   codex app-server -c features.app_server_websocket_compression=true --listen ws://127.0.0.1:4500
   ```

2. Build and publish the updated WebUI. For production, rootless, or Pages Nginx, merge the three compression maps into the active `http` block and the WebSocket negotiation directives into the exact `location = /codex/ws` block. Use the matching template below and keep your existing hostname, access controls, paths, and listeners. Validate the active configuration with `nginx -t` and reload it using the commands for your deployment. For a system Nginx service, run `sudo nginx -t && sudo systemctl reload nginx`. For rootless or Pages, use the runtime prefix and config file from the corresponding startup command and pass `-s reload` after validation.
3. In Chrome, check **Connection diagnostics** for `codex-zstd-stream-v1`. For wire inspection, open the SharedWorker inspector from `chrome://inspect/#workers`, or inspect the page for a direct connection. In **Network → WS**, confirm HTTP 101 and response header `Sec-WebSocket-Protocol: codex-zstd-stream-v1`. Confirm binary frames in both directions beginning with initialization and check that the WebUI loads its thread list.
4. With compression disabled in App Server, the updated proxy selects `codex-json` and the Messages tab shows text. With an older proxy or a direct App Server URL, the browser may show a failed upgrade followed by a 101 with no selected subprotocol. The successful connection uses text. A CSP that blocks the codec’s JavaScript code generation produces two successful upgrades. The first selects compression and carries no RPC traffic. The second selects no subprotocol and carries text.

### Keep common Nginx response headers

On Nginx 1.20.1, a location with its own `add_header` directives replaces the inherited set. Move your existing common directives into a snippet, preserving each environment’s values and any `always` modifiers. For example, a local configuration with these two common headers can place them in `snippets/common-headers.conf` under the active Nginx config directory.

```nginx
add_header Content-Security-Policy "script-src 'self' 'wasm-unsafe-eval'" always;
add_header X-Content-Type-Options nosniff always;
```

Include that snippet in the parent context where the headers were previously defined and inside `/codex/ws` alongside its subprotocol header. Keep the rest of your server and WebSocket location configuration in place. Validate and reload using the commands for your deployment.

```nginx
server {
    include snippets/common-headers.conf;

    location = /codex/ws {
        include snippets/common-headers.conf;
        add_header Sec-WebSocket-Protocol $codex_ws_protocol always;
    }
}
```

## Conversation Markdown

The first non-empty conversation Markdown body loads the integrity-pinned browser build of Marked from jsDelivr. For a deployment with a restrictive CSP, add the SHA-384 source expression to its existing `script-src` directive. For example, an Nginx policy that allows the app and the pinned script can use this header.

```nginx
add_header Content-Security-Policy "script-src 'self' 'sha384-hH4NOxDIQY57RnVrD2fqqLH/RL4DK2iPPnw/nHh2KuepyxA6z62hUUPNnuXf6AMX'" always;
```

Keep any other existing CSP directives and sources required by the deployment. If the browser cannot load or verify the script, messages remain readable and copyable as plain text. When upgrading Marked, verify the new CDN file against the npm distribution and update the integrity pin and CSP together. [Pinned Marked browser build](https://cdn.jsdelivr.net/npm/marked@18.3.0/lib/marked.umd.js)

Publish `assets/mathjax-4.1.3-<content-hash>/` with the rest of `dist/`, including its nested `mathjax-newcm/` directory and license. The lazy loader resolves it relative to the WebUI page, including under a GitHub Pages repository path. Serve the scripts as JavaScript and the fonts as `font/woff2`. MathJax requests scripts and fonts from the page's origin. If your deployment restricts fonts or styles, allow same-origin fonts and the inline style rules that CommonHTML generates. The script policy can keep the same `script-src` sources. [MathJax self-hosting](https://docs.mathjax.org/en/latest/web/hosting.html)

### Conversation diagrams

Publish `assets/mermaid-12.4.1-<content-hash>/` with the rest of `dist/`. It contains the renderer HTML and license. Vite embeds the fixed official Mermaid browser build in that HTML. When Mermaid rendering is enabled in browser settings, the WebUI fetches the document relative to the page when a complete Mermaid fence reaches the rendering queue. Serve `renderer.html` as `text/html` and preserve its generated CSP and script bytes. The same static files work at the site root and under the GitHub Pages repository path.

On deployments with a restrictive application CSP, allow the local renderer document in `frame-src` and `blob:` in `img-src`. The renderer document has its own hash-based CSP. If the host also sets a CSP header on the renderer response, its `script-src` must allow the two generated hashes and its style policy must allow Mermaid's inline styles. Apply the app's script policy to the app document. The standard Nginx static locations serve the renderer under the existing site access policy. The GitHub Pages WebSocket proxy continues to serve only WebSocket traffic.

### HTML visualizations

HTML visualization source travels through the existing App Server file read, and the browser starts execution only when the user selects **Run**. The `srcdoc` iframe uses `sandbox="allow-scripts"` and has an opaque origin. It can make external script, style, image, font, HTTP(S), and WebSocket requests when supported by the destination and the site's existing Content Security Policy. The browser applies CORS and mixed content restrictions. Source, Copy, and Save also work when a CSP blocks execution or network access. [MDN iframe sandbox](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe)

The WebUI passes no RPC handles, endpoint credentials, or storage access to the iframe. HTML can send its contents to an external destination and can attempt connections to reachable App Servers. This includes private rootless Nginx setups that accept WebSockets without Origin validation. Keep that deployment within its documented trust boundary and run only trusted HTML. Retain the production authentication and WebSocket Origin controls. [Rootless Nginx](#rootless-nginx), [OWASP WebSocket Security](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)

### Verify Nginx caching

Publish the HTML, `assets/`, and `icons/` together from the same build. The entry page revalidates on navigation so the browser can discover updated asset URLs and reuse files whose hashes stayed the same. GitHub Pages uses its hosting-side cache settings. Cloudflare Pages uses the [build's `_headers` file](#verify-cloudflare-pages-caching).

For an existing production or rootless installation, use the `$codex_static_cache_control` map from the matching template in `http` and set `add_header Cache-Control $codex_static_cache_control;` in the WebUI `server` block. Replace the older `$codex_vendor_cache_control` map and header if present. Keep common `add_header` directives in the same block. If the static location declares its own headers, include the cache directive and common headers there to preserve header behavior on Nginx 1.20.1. Validate with `nginx -t` and reload using the commands for your deployment. [Nginx response header rules](https://nginx.org/en/docs/http/ngx_http_headers_module.html#add_header)

| Response path or outcome | Expected `Cache-Control` from the templates |
| --- | --- |
| `/` and `/index.html` | `no-cache` |
| Hashed JavaScript, CSS, and icons | `private, max-age=31536000, immutable` |
| Files in the hashed Mermaid and MathJax directories | `private, max-age=31536000, immutable` |
| Other static files and error responses | No immutable directive |

Verify both `200` and conditional `304` responses. For a production deployment, also check that anonymous requests still receive an authentication challenge. In Chrome, leave **Disable cache** unchecked and navigate away before revisiting the app in the same profile. After updating the build, the Network panel should show new hashed URLs transferred and previously seen URLs served from the cache. Use ordinary navigation because an explicit reload can force revalidation.

### Verify library caching

Check the hashed Mermaid renderer, MathJax startup script, a CommonHTML font, and both licenses against the cache policy above. Enable **Render Mermaid diagrams in conversations** under **Connection Settings → History & Attachments**. Open a conversation containing a Mermaid diagram and a formula, navigate away, and revisit it. Chrome should reuse the renderer, scripts, and fonts from its cache. Request a missing file in each hashed library directory and check that the `404` carries no immutable directive.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Configuration error | Run the documented `nginx -t` command. Use the file and line number it reports. For development, put `map` in `http` and both locations inside `server`. |
| Permission denied for PID, log, or temporary files | For rootless or Pages Nginx, check that the prefix is the documented runtime directory and that your user can write its files and subdirectories. Check parent directory traversal permissions and launch with `-e stderr` to direct startup diagnostics to the terminal. |
| Port already in use | On Linux, inspect listeners with `ss -ltn`. Stop the conflicting instance that you own or choose a free Nginx port and update the browser URL and Serve target accordingly. In Vite mode, `--strictPort` reports a conflict on `5173`. |
| Static files missing or wrong MIME type | Run `npm run build`, check `dist/index.html`, `dist/assets/` and `dist/icons/`, then inspect the failing asset URL and response `Content-Type` in the browser. JavaScript must have a JavaScript MIME type and CSS must be `text/css`. |
| HTTP 400 on the WebSocket request | Verify the request uses a WebSocket upgrade. A plain HTTP request to `/codex/ws` can return 400. Check that any proxy in front of Nginx supports WebSocket upgrades. |
| HTTP 403 | For a WebSocket upgrade through the production or Pages proxy, check the request's exact Origin against the allowlist. For static files, check permissions and directory indexes. In Vite mode, check the hostname allowlist. |
| HTTP 404 | Check the requested path and the build output. The WebSocket location matches exactly `/codex/ws`, and the trailing slash in `proxy_pass http://127.0.0.1:4500/;` sends it to upstream `/`. |
| HTTP 502 | Check the Nginx error log and verify the upstream is listening on `127.0.0.1:4500` for Codex or `127.0.0.1:5173` for Vite. |
| WebSocket upgrades but Codex fails to initialize | Check the WebSocket messages in the browser for the `initialize` response, then check the App Server's terminal for errors. Verify the listener is a compatible Codex App Server started with the documented WebSocket transport and CLI version. |
| Tailscale access fails | Test loopback on the host first, then use `tailscale status` and `tailscale ip -4` to check connectivity and the listen address. For HTTPS, use `tailscale serve status` to check the URL and loopback target. Check client authorization for the selected access method. |
| Vite HMR fails | In the browser's Network panel, look for a separate WebSocket with subprotocol `vite-hmr`. Check its upgrade headers and that it connects through the Nginx URL or the Serve HTTPS URL. Check Vite's allowed host and review any `server.ws` overrides if the browser tries to connect directly to `5173`. |

Follow `error.log` and `access.log` using the log command above. In browser developer tools, open the Network panel, filter for WebSockets, and reload. The request to `/codex/ws` should show **HTTP 101 Switching Protocols**. A successful upgrade may appear in the Nginx access log only after the socket closes. You can also check the upgrade from the host without sending RPC messages.

```sh
curl --http1.1 -i -N --max-time 3 \
  -H 'Connection: Upgrade' \
  -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  -H 'Origin: http://127.0.0.1:5901' \
  http://127.0.0.1:5901/codex/ws
```

If the connection stays open, curl times out after printing the 101 response. Check protocol initialization separately in the browser.

## Automated checks

Use Node.js 22.12+ on the 22.x line, Node.js 24.x, or Node.js 26+. From the repository root, install the locked dependencies with `npm ci`. Use `npm run dev` to start Vite. To access Vite and App Server through the same origin, follow [Live development with Vite](#live-development-with-vite).

Run these checks from the repository root.

```sh
npm run typecheck
npm test
npm run test:browser
python3 -B -m unittest discover -s tests/python
npm run build
```

The local build includes type checking and writes the site to `dist/`. The release workflow uses this build to package tagged commits. To reproduce the Pages build after `npm ci`, run `npm exec -- vite build` and check `dist/index.html`.

Playwright uses an existing stable Google Chrome installation via its `chrome` channel and starts Vite automatically. Most tests intercept browser WebSockets. The compression test uses a loopback WebSocket fixture with the independent Zstandard implementation available in Node 22.15 and later. These tests need neither a Codex account nor Nginx.

## Verification

| Evidence | Phase 1.5 coverage |
| --- | --- |
| Unit and mocked Chrome | Wire validation, stale connections, history/live reconciliation, uncertain sends, approval controls, endpoint-specific storage and streaming responsiveness. |
| Native App Server 0.171.0 with a local model fixture | Handshake, listing, thread creation, prompt streaming, interruption, reconnect during execution, recovery after server restart, command approval replay with explicit cancel, and file-change approval with explicit decline. The declined file was not created. |
| Local deployment | Chrome loaded the production build and retrieved native threads through a disposable rootless Nginx proxy. A later loopback check with mock App Server responses verified assets, the default WebSocket and thread listing through both self-hosted templates, including production TLS and Basic authentication. A separate frontend registered the WSS URL through a local TLS relay and Pages Nginx. The proxy returned HTTP 101 for the exact configured Origin and 403 for a different or absent Origin. |
| Historical hosted CI and Pages | All CI steps passed for `83ffa45`. The automatic Pages build and deploy jobs succeeded for the same commit, and the public static page returned HTTP 200. The direct-push Pages workflow awaits publication verification after merge to `main`. CI run · Pages run |
| Pending host verification | Authenticated provider execution, App Server access from a remote tailnet device and through Tailscale Serve, and configured production TLS/authentication. The local tailnet had no configured Serve HTTPS handler. |

### Rootless Nginx and Tailscale checklist

1. Start a pinned App Server and validate the chosen Nginx template before enabling it. Use a dedicated workspace and a new test thread with no existing conversations in scope.
2. Open the static page on loopback, then repeat from an authorized tailnet device through the intended direct listener or Serve URL. Check static assets, WebSocket upgrade and initialization. With Serve the endpoint should use `wss://`.
3. Submit a harmless prompt with the configured provider, observe incremental output and verify the final item and history after reload. Interrupt a separate turn and confirm its terminal state.
4. Exercise one command and one file-change approval using disposable inputs. Confirm each approval identifies its thread and action. After disconnect, use the request reissued by the server and verify the old control cannot respond.
5. Test an idle disconnect, a disconnect during execution and a device sleep or network switch. Reconnect and inspect the selected history and retained draft before making any new submission. Repeat after restarting the disposable App Server.
6. For Pages or a protected production proxy, verify an expected Origin upgrades and an unexpected Origin is denied. For production also verify TLS and that authentication is required. Keep the intentionally permissive rootless option within the trust boundary above.
