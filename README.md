# Codex WebUI

A static, vanilla TypeScript client for Codex App Server. Open and resume threads, send prompts, follow output, interrupt turns, and answer approvals.

The conversation timeline renders agent replies as Markdown with copyable code blocks. It shows reasoning summaries, plans, command details, and file diffs when App Server provides them.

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
