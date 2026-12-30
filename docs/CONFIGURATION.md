# Configuration reference

## Deployment configuration (`.env`)

`docker-compose.yml` reads the repository-root `.env`. `scripts/install.sh` writes it with mode `600`; keep it out of version control. The JSON Schema is [config/hyperjet.schema.json](../config/hyperjet.schema.json).

| Key | Default | Notes |
| --- | --- | --- |
| `DOMAIN` | none (required) | Public hostname. DNS `A`/`AAAA` must point at the VPS. Caddy gets the certificate and HTTP/3 endpoint from this name. |
| `ACME_EMAIL` | none (required) | ACME account email passed to Caddy. |
| `SOCKS5_URL` | empty | Accepted forms: `socks5://host:port`, `socks5h://host:port`, or `host:port` (the Rust server and installer add `socks5://`). An explicit port is required. Empty means direct VPS sockets (development only, exposes the VPS IP). When set, targets see the SOCKS5 exit IP. |
| `SOCKS5_USER` | empty | Overrides any username in `SOCKS5_URL`. A username override with no `SOCKS5_PASS` means an empty password. |
| `SOCKS5_PASS` | empty | Overrides any password in `SOCKS5_URL`. Never printed in logs. |
| `COMPAT_SOCKS5_URL` | empty | Optional separate SOCKS5 endpoint for the compatibility profile. Empty reuses `SOCKS5_URL`. |
| `RUST_LOG` | `info` | epoxy-server log filter. |
| `PUBLIC_IP` | empty | Public IP for Neko's `NEKO_WEBRTC_NAT1TO1`. Required in practice for remote WebRTC clients; the installer auto-detects it with `https://api.ipify.org` when compatibility is requested. |
| `NEKO_SCREEN` | `1280x720@30` | Neko desktop resolution and refresh rate. |
| `NEKO_USER_PASSWORD` | compose default | Neko `neko` user password. The installer generates a random value when compatibility is enabled. |
| `NEKO_ADMIN_PASSWORD` | compose default | Neko `admin` user password. The installer generates a random value when compatibility is enabled. |

Values written by the installer are double-quoted and escaped for Compose dotenv. The installer rejects newline characters in values.

## Frontend configuration (`apps/web/public/config.js`)

`self.HYPERJET_CONFIG` is a frozen object loaded by the landing page and the Service Worker. The JSON Schema is [config/frontend.schema.json](../config/frontend.schema.json).

| Field | Current value | Purpose |
| --- | --- | --- |
| `proxy.prefix` | `/scramjet/` | Scramjet URL prefix. The Caddyfile and Service Worker both expect this value. |
| `proxy.wispUrl` | `/wisp/` | Wisp WebSocket path. Must match `[wisp].prefix = "/wisp"` in `infra/epoxy/config.toml` (`/wisp/` ends with `/wisp/`). |
| `proxy.transportUrl` | `/epoxy/index.mjs?v=4` | EpoxyTransport module path served by the Node static server. The `v` query busts stale browser cache after transport patches. |
| `proxy.serviceWorkerUrl` | `/sw.js` | Service Worker script. |
| `proxy.searchTemplate` | DuckDuckGo `?q=%s` | Search URL template; `%s` receives the encoded query. |
| `proxy.files` | `/scram/scramjet.*` | Paths for the Wasm and JS bundles prepared by `scripts/prepare-scramjet.mjs`. |
| `features.binaryFastPath` | `true` | Raw streaming path for image/font/audio/video/track requests. |
| `features.edgeCache` | `true` | Enable Cache API + IndexedDB edge cache. |
| `features.workerRewrites` | `true` | Rewrite same-origin JavaScript in the worker pool hosted by the shell page. |
| `features.rewriteWorkers` | `3` | Worker pool size, clamped to 1–6. |
| `features.workerUrl` | `/rewriter-worker.js` | Worker script that loads the patched Scramjet bundle. |
| `features.hoverPrefetch` | `true` | `HEAD` warm-up on hover/focus of `[data-hyperjet-url]` elements. |
| `features.hoverPrefetchDelayMs` | `60` | Hover intent delay. |
| `cache.name` | `hyperjet-edge-v1` | Cache Storage bucket. On activate, other `hyperjet-edge-*` buckets are deleted. |
| `cache.maxEntries` | `2500` | LRU entry limit in IndexedDB. |
| `cache.maxBytes` | `268435456` (256 MiB) | LRU byte budget based on stored `Content-Length` (or a 4 KiB estimate when absent). |
| `cache.maxObjectBytes` | `33554432` (32 MiB) | Responses with a larger `Content-Length` are not cached. |
| `cache.minMaxAgeSeconds` | `86400` | Cache-Control `max-age` threshold when the URL has no fingerprint/immutable marker. |
| `compatibility.enabled` | `true` | Shows the Compatibility Mode link. The target only exists when the compat profile is running. |
| `compatibility.url` | `/compat/` | Must match Neko's `NEKO_SERVER_PATH_PREFIX` and the Caddy reverse proxy. When Neko is not running (local demo and Render), the Node server serves `compat.html` help here. |

### Cache eligibility

A response is stored only when all of these hold:

- request method is `GET`, no `Range` header, request cache is not `no-store`;
- response status is `200`;
- no `Set-Cookie`, `Cache-Control: no-store`, `private`, or `no-cache`;
- `Vary` is not exactly `*`;
- `Content-Length` does not exceed `maxObjectBytes`;
- for `kind: "script"`: the URL looks fingerprinted (a path segment token of 7+ characters containing a letter and a digit, e.g. `main.4f3a2b1c.js`, `chunk-BX3k9aQ.js`) **and** the response has `immutable` or `max-age >= minMaxAgeSeconds`;
- for `kind: "binary"`: `immutable`, `max-age >= minMaxAgeSeconds`, or a fingerprinted URL.

Stored responses have `Vary` and `Set-Cookie` stripped and use `Cache API match(..., { ignoreVary: true })`. Cache hits get `X-HyperJet-Cache: HIT`; both fast paths add `X-HyperJet-Path: binary-fast | worker-rewrite | script-passthrough`.

Concurrent requests for the same cache key share one in-flight fetch (`inflight` map). Cache pruning runs every 32 writes and removes entries in `lastHit` order until both count and byte budgets fit. Metadata and responses live in the Service Worker origin storage and are cleared by deleting site data or sending `{ type: "hyperjet:cache-clear", id }` to the Service Worker.

## Epoxy server (`infra/epoxy/config.toml`)

Key values and why:

- `[server].bind = ["tcp", "0.0.0.0:4000"]` — reachable only on the Compose network; Caddy is the public entry point.
- `[server].use_real_ip_headers = true` — trusts `X-Forwarded-For` / `X-Real-IP` from Caddy for logs/stats.
- `[wisp].prefix = "/wisp"` and `wisp_v2 = true` — epoxy-server routes WebSocket requests whose path ends with `/wisp/`.
- `[wisp].extensions = ["udp", "motd"]` — enables Wisp UDP streams and MOTD.
- `[stream].allow_udp = true` — required for Wisp UDP; with `SOCKS5_URL` set these become SOCKS5 UDP associations.
- `[stream].allow_loopback = false`, `allow_multicast = false`, `allow_global = true`, `allow_non_global = false` — restricts direct/local IP targets. When `SOCKS5_URL` is set, these checks are applied only to literal IP targets; domain names are resolved by the SOCKS5 proxy.

Epoxy server reads `SOCKS5_URL`, `SOCKS5_USER`, and `SOCKS5_PASS` from the environment at startup. With `SOCKS5_URL` set, every TCP and UDP stream goes through SOCKS5, so target sites see the proxy's exit IP instead of the VPS IP. Without it, target sites see the VPS IP directly. An invalid `SOCKS5_URL` (bad scheme, missing port, overlong credentials) makes startup fail with a clear error. Logs print only the proxy host:port and whether authentication is configured.

## Service Worker message API

For debugging, a page or extension can send messages to the active Service Worker via `registration.active.postMessage(...)`:

- `{ type: "hyperjet:cache-stats", id }` → response `{ type: "hyperjet:cache-stats", id, stats }` with `{ cacheName, entries, bytes, maxEntries, maxBytes }`.
- `{ type: "hyperjet:cache-clear", id }` → response `{ type: "hyperjet:cache-clear", id, ok: true }`.
