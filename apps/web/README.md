# HyperJet web shell (`apps/web`)

This directory is based on [MercuryWorkshop/Scramjet-App](https://github.com/MercuryWorkshop/Scramjet-App) and contains the browser shell and static server for HyperJet. See the [root README](../../README.md) for deployment and architecture.

## What is here

- `src/index.js` — Fastify static server. Adds COOP/COEP/CORP and `Origin-Agent-Cluster` headers, serves `public/` plus `/scram/`, `/epoxy/` (from `@mercuryworkshop/epoxy-transport/dist`), and `/baremux/` (from `@mercuryworkshop/bare-mux/dist`), and exposes `/healthz`. It does not run a Wisp server; WebSocket traffic goes to the Rust epoxy server via Caddy.
- `scripts/prepare-scramjet.mjs` — copies the pinned Scramjet 1.1.0 browser bundle into `public/scram/`, verifies internal module markers, and injects `globalThis.$hyperjetRequire` for the rewriter workers.
- `scripts/smoke-rewriter.mjs` — Node VM smoke test that loads the patched bundle and rewrites a small JS module through the Wasm rewriter.
- `public/sw.js` — Service Worker. Routes Scramjet-prefixed requests, streams binary destinations directly, rewrites scripts in the worker pool, uses the edge cache when eligible, and falls back to stock Scramjet.
- `public/rewriter-worker.js`, `public/hyperjet/rewrite-pool.js` — dedicated worker rewriter and pool with SharedArrayBuffer slot counters.
- `public/hyperjet/cache.js` — Cache API + IndexedDB edge cache with LRU pruning.
- `public/config.js` — `self.HYPERJET_CONFIG` documented by `config/frontend.schema.json`.
- `public/index.html`, `index.css`, `index.js`, `prefetch.js`, `register-sw.js`, `search.js`, `404.html` — landing shell and hover prefetch.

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
