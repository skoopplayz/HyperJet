# HyperJet web shell (`apps/web`)

This directory is based on [MercuryWorkshop/Scramjet-App](https://github.com/MercuryWorkshop/Scramjet-App) and contains the browser shell and static server for HyperJet. See the [root README](../../README.md) for deployment and architecture.

## What is here

- `src/index.js` — Fastify static server. Adds COOP/COEP/CORP and `Origin-Agent-Cluster` headers, serves `public/` plus `/scram/`, `/epoxy/` (from `@mercuryworkshop/epoxy-transport/dist`), and `/baremux/` (from `@mercuryworkshop/bare-mux/dist`), and exposes `/healthz`. It does not run a Wisp server; WebSocket traffic goes to the Rust epoxy server via Caddy.
- `scripts/prepare-scramjet.mjs` — copies the pinned Scramjet 1.1.0 browser bundle into `public/scram/`, verifies internal module markers, injects `globalThis.$hyperjetRequire` for the rewriter workers, and patches EpoxyTransport 3.0.2 so request/response headers and plain-object WebSocket headers match the formats Scramjet 1.1.0 and EpoxyTransport `connect()` expect.
- `scripts/smoke-rewriter.mjs` — Node VM smoke test that loads the patched bundle and rewrites a small JS module through the Wasm rewriter.
- `public/sw.js` — Service Worker. Routes Scramjet-prefixed requests, streams binary destinations directly, asks the shell page's worker pool to rewrite scripts, uses the edge cache when eligible, and falls back to stock Scramjet.
- `public/index.html`, `public/index.css`, `public/index.js` — rounded browser shell: clean top bar, circular navigation/theme/settings buttons, pill address bar, Google-style start page with the HyperJet sticker logo and one search bar (no shortcut tiles), rounded settings sheet, cache controls, and a CAPTCHA/Cloudflare notice that links to Compatibility Mode.
- `public/hyperjet-logo.svg` — blue HyperJet sticker logo (globe, jet, subtitle) used on the start page and help pages; not color-inverted in dark mode.
- `public/hyperjet-mark.svg` — rounded HyperJet app mark used in the top bar and as the favicon.
- `public/compat.html` — help page served at `/compat/` when the compatibility desktop is not running. Production Caddy sends `/compat/*` to Neko instead when the compat profile is enabled.
- `public/rewriter-worker.js`, `public/hyperjet/rewrite-pool.js` — dedicated worker rewriter and pool with SharedArrayBuffer slot counters.
- `public/rewrite-host.js` — page-side host for the worker pool. The shell page receives rewrite jobs from `sw.js` over a `MessageChannel`; Chromium does not expose `Worker` inside `ServiceWorkerGlobalScope`.
- `public/hyperjet/cache.js` — Cache API + IndexedDB edge cache with LRU pruning.
- `public/config.js` — `self.HYPERJET_CONFIG` documented by `config/frontend.schema.json`.
- `public/prefetch.js`, `public/register-sw.js`, `public/search.js`, `public/404.html` — hover prefetch, Service Worker registration, URL/search parsing, and the not-found page. `index.html` loads `/hyperjet/rewrite-pool.js` and `/rewrite-host.js` before the shell scripts.

## Scripts

```bash
npm ci --ignore-scripts
npm run prepare:scramjet
npm run check
node scripts/smoke-rewriter.mjs
npm start
```

`npm start` runs preparation first (`prestart`) and listens on `PORT` (default `8080`, host `0.0.0.0`). For real browsing, start the Rust epoxy server and a reverse proxy/Wisp endpoint, or use the root Compose stack.

## Dependencies

- `@mercuryworkshop/scramjet` — pinned to the official release tarball `v1.1.0`.
- `@mercuryworkshop/bare-mux` `^2.1.9` — browser transport multiplexer.
- `@mercuryworkshop/epoxy-transport` `3.0.2` — Epoxy Wasm TLS transport.
- `fastify` and `@fastify/static` — static server.

`libcurl-transport` and `wisp-js` were removed from the upstream app; WebSocket/Wisp handling lives in the Rust server.
