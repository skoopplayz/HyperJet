# HyperJet architecture

HyperJet combines five request-path optimisations with a Rust Wisp server fork and an optional compatibility desktop. This document describes the exact data flow, the boundaries between components, and what was verified in the development environment.

## Components

```text
                         ┌──────────────────────────────────────────────┐
  browser              │ Caddy :443 (h3/h2/h1, ACME)                  │
  ┌────────────┐       │  /             → 103 Early Hints + web:8080  │
  │ landing UI │──TLS─▶│  /sw.js,/scram → web:8080 (COOP/COEP)        │
  │ + iframe   │       │  /wisp/*       → epoxy:4000 (WebSocket)      │
  └─────┬──────┘       │  /compat/*     → tun2socks:8080 (optional)   │
        │ Service      └───────────────┬───────────────┬──────────────┘
        │ Worker                      │               │
        ▼                             ▼               ▼
  ┌────────────────┐          ┌──────────────┐  ┌────────────────────┐
  │ sw.js          │  Wisp WS │ epoxy-server │  │ tun2socks + Neko   │
  │  ├ fast binary │◀────────▶│  SOCKS5 TCP  │  │  (compat profile)  │
  │  └ edge cache  │  (Epoxy) │  SOCKS5 UDP  │  └─────────┬──────────┘
  └───────┬────────┘          └──────┬───────┘            │
          │ rewrite job / result    │                    │
          ▼                         │                    │
  ┌────────────────┐                │                    │
  │ shell page     │                │                    │
  │ rewrite-host   │                │                    │
  │ 3 Wasm workers │                │                    │
  └───────┬────────┘                │                    │
          │ BareMux + EpoxyTransport│                    │
          └─────────────────────────┴─────────SOCKS5────┴──▶ residential proxy ──▶ target sites
```

- **Caddy** terminates TLS, negotiates HTTP/3 or HTTP/2/1.1, adds COOP/COEP/ CORP to web routes, emits 103 Early Hints for the shell, and proxies `/wisp/*` and `/compat/*` without stripping paths.
- **web** is a Fastify static server. It serves the shell, the pinned/patched Scramjet bundle, BareMux, and EpoxyTransport. It does not proxy target sites itself.
- **epoxy-server** is the HyperJet fork of the Rust Wisp server. It accepts Wisp v2 WebSocket connections at `/wisp/` and opens TCP or UDP streams to targets, either directly or via SOCKS5.
- **tun2socks + Neko** exist only in the optional `compat` Compose profile. Neko joins tun2socks' network namespace, so all its traffic follows the same SOCKS5 egress.

## Request lifecycle (fast Scramjet pipeline)

1. The browser loads `/` and `/sw.js` from Caddy (COOP/COEP headers make the origin cross-origin isolated). The landing page calls `ScramjetController.init()`, opens the `$scramjet` IndexedDB database, and stores the Scramjet config. `register-sw.js` registers `/sw.js` and waits for `controllerchange`.
2. `index.js` asks BareMux to use `/epoxy/index.mjs?v=4` (the version query busts stale browser caches) with `wss://host/wisp/`. BareMux creates its transport worker; EpoxyTransport loads its embedded Wasm TLS module and connects to epoxy-server through Caddy. `scripts/prepare-scramjet.mjs` patches EpoxyTransport 3.0.2 to accept the plain-object request headers sent by Scramjet/BareMux, to return a response header map that Scramjet 1.1.0 can read, and to normalize the plain-object WebSocket request headers from bare-mux into the iterable entries that `connect()` expects. Without the WebSocket patch, every proxied `wss://` connection throws inside the transport and stays in `CONNECTING`.
3. When the user opens a URL, the site loads in an iframe whose URL is `${prefix}${codecEncode(target)}`. The Service Worker intercepts the navigation. For documents and other non-fast-path requests it delegates to stock `scramjet.fetch(event)` (HTML/CSS/JS rewriting, header rewriting, cookie emulation).
4. Inside the proxied page, the browser requests subresources from the same Scramjet prefix. The Service Worker's `fetch` handler runs `handleRequest`:

### Binary fast path

For `request.destination` in `{image, font, audio, video, track}` and `GET` requests without a cache hit, `sw.js`:

- decodes the target URL from the proxied request (control params `type`, `dest`, `topFrame`, `parentFrame` are stripped; other query params are restored after decoding);
- builds upstream headers: forwards non-hop-by-hop headers, drops browser `Cookie`/`Referer`/`Origin`/`Sec-Fetch-*`, adds the Scramjet cookie jar value, reconstructs a referrer under the default `strict-origin-when-cross-origin` style, sets `Sec-Fetch-Dest/Mode/Site` from the request, and sets `Origin` only if the browser sent one;
- calls `scramjet.client.fetch(target, { redirect: "follow", credentials: "omit", ... })` directly, skipping the rewriter;
- returns `new Response(response.body, ...)` so the readable stream flows from the Wisp WebSocket to the page without `arrayBuffer()` buffering;
- strips target security/origin headers that do not apply to the HyperJet origin and returns `X-HyperJet-Path: binary-fast`.

If anything throws, the Service Worker logs and falls back to `scramjet.fetch(event)`.

Limitations: because BareClient follows redirects internally for this path, `Set-Cookie` headers on intermediate redirect responses are not collected (final responses are processed). `HEAD` requests and `Range` requests use stock Scramjet.

### Worker rewriter path

For `request.destination === "script"` and `GET`:

1. `fetchScriptWithWorker` performs the same BareClient fetch/header/cookie work, then buffers the script body (needed by the Wasm parser) and calls `rewriteInPage({ config, bytes, url, meta, module })`. Chromium does not expose `Worker` inside `ServiceWorkerGlobalScope`, so the Service Worker cannot spawn dedicated workers itself. Instead it finds a controlled HyperJet shell window (`/` or `/index.html`), sends the job with `client.postMessage` and a `MessageChannel`, and waits for the result. If no shell page is open, the job times out, or the page reports an error, the request falls back to stock `scramjet.fetch(event)`.
2. The shell page loads `/hyperjet/rewrite-pool.js` and `/rewrite-host.js`. `rewrite-host.js` creates `HyperJetRewritePool` and, on each `hyperjet:rewrite` message, calls `pool.rewrite(payload)` and returns the result on the transferred `MessagePort`. The pool creates `features.rewriteWorkers` dedicated workers (default 3, clamped 1–6) with `rewriter-worker.js`.
3. `rewriter-worker.js` calls `importScripts("/scram/scramjet.all.js")`. The prepare script has patched the bundle at the single upstream marker `globalThis.$scramjetRequire=...` to also expose `globalThis.$hyperjetRequire = (id) => r(id)`.
4. The worker loads internal module `37` (config, codecs, flags), module `1478` (`rewriteJs`), and module `1561` (Wasm loader and rewriter cache). It calls `Nk(config)`, `Ec()`, `await n$()` once, then for each job calls `jsRewriter.o(bytes, url, meta, module)`. `meta.base`/`meta.origin` are `URL` objects reconstructed from the final URL. The worker transfers the `Uint8Array` buffer to the page, which returns it to the Service Worker.
5. The Service Worker builds a fresh `Response` with rewritten headers (`Content-Encoding`, `Content-Length`, `ETag` removed) and `X-HyperJet-Path: worker-rewrite`. Non-200 or empty responses pass through without rewriting. The `rewriteJs` internals are stock Scramjet 1.1.0, so the transformation matches stock output (including `$scramjet$wrap` etc.); only the execution thread differs.

Pool scheduling: `HyperJetRewritePool` in the shell page creates `features.rewriteWorkers` classic workers. With COOP/COEP, `crossOriginIsolated` allows allocating `new SharedArrayBuffer((workers + 1) * 4)` and viewing it as `Int32Array`. Worker slot `i` holds its in-flight job count. Before dispatch the pool increments the least-loaded slot with `Atomics.add`; on reply or worker failure it decrements with `Atomics.sub` and rejects/respawns dead workers. Without `SharedArrayBuffer`, plain `busy` counters provide the same selection. When the Scramjet config changes, the pool terminates and respawns workers so no rewriter holds stale config closures.

The script path only caches responses that also qualify under the cache policy below.

### Edge cache

`HyperJetEdgeCache` uses two browser stores:

- `caches.open(HYPERJET_CONFIG.cache.name)` for response `Response` objects;
- IndexedDB `hyperjet-edge` / object store `entries` (`keyPath: "key"`, index `lastHit`) for `{ key, url, kind, size, cachedAt, lastHit, hits }`.

`fetchAndCache(event, plan, produce)` first checks the Cache API unless the request cache mode is `reload`/`no-cache`. A hit returns a new `Response` around the cached body with `X-HyperJet-Cache: HIT`; `event.waitUntil(touch(key))` updates LRU metadata without delaying the response. On a miss, concurrent requests for the same key share one in-flight promise. The response is cloned: one clone is returned to the page and the other is stored if cacheable. `Vary` and `Set-Cookie` are removed from the stored copy and `Vary` is ignored on lookup.

Cacheable means `GET`, status 200, no `Range`, no `Set-Cookie`, no `no-store`/`private`/`no-cache`, `Vary != "*"`, size within `maxObjectBytes`, and either:

- script: URL looks fingerprinted (token of 7+ alphanumeric/underscore/hyphen characters containing a letter and a digit in a path segment) and response has `immutable` or `max-age >= minMaxAgeSeconds`; or
- binary: `immutable`, `max-age >= minMaxAgeSeconds`, or fingerprinted URL.

Writes increment a counter; every 32 writes `prune()` sorts metadata by `lastHit` and deletes oldest entries from both Cache API and IndexedDB until `maxEntries` and `maxBytes` both fit. Cache buckets named `hyperjet-edge-*` other than the configured name are deleted on `activate`.

### Stock Scramjet path

Everything else—document/iframe navigation, CSS, workers, POST/other methods, non-fingerprinted scripts, requests with `Range`, and `/scram/scramjet.wasm.wasm` when requested as a script—is delegated to `scramjet.fetch(event)`. Request handling still benefits from COOP/COEP, HTTP/3, SOCKS5 egress, and the Epoxy transport. The Service Worker bypasses Scramjet's wasm-path interception for non-script requests so the raw `.wasm` file can be preloaded and fetched by rewriter workers. The prepare-script patch keeps EpoxyTransport 3.0.2 compatible with Scramjet 1.1.0 on this path as well.

## Browser shell and challenge fallback

`public/index.html`, `public/index.css`, and `public/index.js` provide a rounded, minimal browser shell. A clean top bar holds the rounded HyperJet app mark (`hyperjet-mark.svg`), circular back/forward/reload/home buttons, a pill address bar with a circular arrow submit button, a theme toggle, and a settings button. All toolbar icons are simple rounded-stroke SVGs. The start page is Google-style: the blue HyperJet sticker logo (`hyperjet-logo.svg`) and one large rounded search bar, with no shortcut tiles, footer, or extra links. Errors appear below the search bar only when opening a page fails. The rounded settings sheet stores theme (System/Light/Dark) and search engine choices in `localStorage`, reports isolation status and rewriter worker count, requests cache statistics and cache clearing from the Service Worker, and explains the Compatibility Mode/CAPTCHA fallback. The logo and mark are not color-inverted in dark mode.

The shell inspects the same-origin proxied iframe for common Cloudflare Turnstile challenge markers and reCAPTCHA/hCaptcha widgets after each load and every 2.5 seconds. When it finds one, it shows a warning bar with **Open Compatibility Mode** and **Copy link** actions instead of attempting to solve the check. Clicking through to `/compat/` reaches Neko when the compatibility profile is enabled in production Caddy. On local and single-container Render deployments where Neko is absent, the Node server serves `compat.html`, a help page with the requirements. HyperJet never solves CAPTCHAs automatically; see [CAPTCHA.md](CAPTCHA.md) for limits and setup.

The Render Blueprint (`render.yaml`, `Render.Dockerfile`, `infra/render/Caddyfile`, `infra/render/start.sh`) packages Caddy, the Node shell, and Rust epoxy-server into one container named `hyperjet-on-render`, documented as **HyperJet on Render** in [RENDER.md](RENDER.md). It uses direct egress unless `SOCKS5_URL` is set and cannot run Neko.

## Early Hints and prefetch

Caddy's `handle /` and `handle /index.html` blocks set:

```text
Link: </scram/scramjet.all.js>; rel=preload; as=script,
      </scram/scramjet.wasm.wasm>; rel=preload; as=fetch; crossorigin,
      </epoxy/index.mjs>; rel=modulepreload,
      </baremux/index.js>; rel=preload; as=script
```

Then `respond 103` writes the current headers as an HTTP 103 interim response and continues to `reverse_proxy web:8080`. Caddy's adapted route for these blocks is `headers → headers → static_response → reverse_proxy`, confirmed with `caddy adapt --validate`. The same `Link` header is also present on the final response.

`prefetch.js` listens for `pointerover`, `pointerout`, and `focusin` on `[data-hyperjet-url]` elements. After `hoverPrefetchDelayMs` (default 60 ms), it calls `window.hyperjetWarmUrl(url)`, which ensures the Service Worker controls the page, waits for `ensureTransport()`, encodes the target URL with `scramjet.encodeUrl`, and sends a `HEAD` request with `X-HyperJet-Prefetch: 1` to the proxied URL. The Service Worker forwards this through stock `scramjet.fetch` on a HEAD request, which resolves DNS/TCP/TLS on the SOCKS5 egress side and initialises a Wisp stream; nothing is cached from the prefetch. A 60-second per-URL cooldown avoids repeated work.

## SOCKS5 egress backend

Configuration is resolved once at startup in `socks5::SOCKS5` (lazy static `Option<Arc<Socks5Config>>`). When `SOCKS5_URL` is set, all TCP and UDP streams (including proxied WebSockets and Wisp UDP) use the SOCKS5 proxy, and target sites see the SOCKS5 exit IP, not the VPS IP. No `SOCKS5_URL` means direct sockets from the VPS/Render IP and a startup log line that says so. No extra setting is required for masking.

### Policy and DNS

`stream::resolve()` receives a `ResolvedPacket` with host/port. Existing policy (blocked hosts, allowed hosts, ports, loopback/multicast/global flags, TCP/UDP host lists) runs first for domain names and IP literals. When `SOCKS5` is set it then:

- for literal IP targets, checks `ip_permitted()` (loopback/multicast/global flags) and rejects with `ResolvedPacket::Blocked` if disallowed;
- for all allowed targets, returns the packet unchanged without calling the local hickory resolver.

`stream::connect()` then constructs `ClientStream::SocksTcp` via `Socks5Config::connect_tcp(host, port)` or `ClientStream::SocksUdp` via `Socks5Config::connect_udp(host, port)`. Direct mode keeps the original `TcpStream`/`UdpSocket` code.

### TCP

`Socks5Config::connect_tcp` resolves the proxy's own hostname locally and tries its addresses in order with a 15-second timeout, calling `Socks5Stream::connect` (no auth) or `Socks5Stream::connect_with_password` (username/password) with `(&str, u16)` so the destination hostname is sent inside the SOCKS5 request (`ATYP_DOMAIN`). Proxy authentication failures and connection errors are returned with context; credentials are never included in error strings.

### UDP ASSOCIATE (custom RFC 1928)

`tokio-socks` 0.5.3 has no UDP API, so `socks5.rs` implements:

1. Parse the proxy address; open a TCP connection with a 15-second timeout.
2. Greet with offered methods `[0x00]` or `[0x00, 0x02]` when credentials exist; verify the chosen method, and if `0x02`, send RFC 1929 username/password authentication.
3. Send `UDP ASSOCIATE` (`CMD 0x03`) with target `0.0.0.0:0`; parse the relay `BND.ADDR`/`BND.PORT` from the reply.
4. Keep the TCP control connection in the `Socks5UdpStream` (with its `TcpStream`), because the association lives until the control connection closes.
5. Open a UDP socket bound to an ephemeral local port. If the relay address is the unspecified address (`0.0.0.0` or `::`), substitute the proxy's TCP peer IP.
6. `send(payload)` wraps bytes as `[0,0,0, RSV, FRAG=0, ATYP, DST.ADDR, DST.PORT, payload]` using the target hostname or IP; `recv(buf)` strips and validates the SOCKS5 UDP header, returning only payload and skipping fragments (`FRAG != 0` is rejected). Datagrams from any other source are ignored.

Unit tests cover IPv4/IPv6/domain address encoding and UDP payload/offset parsing; a live handshake is not covered by unit tests.

### Relay integration

- `handle/wisp/mod.rs`: `copy_fast<S: AsyncRead + AsyncWrite + Unpin>` relays a mux stream with a TCP-like stream using `tokio::io::split`. `ClientStream::SocksUdp` uses a `select!` loop with a 65,507-byte buffer between `Socks5UdpStream::recv/send` and the mux stream's data frames, then closes the mux stream with `Voluntary`/`Unexpected`.
- `handle/wsproxy.rs`: `relay_ws_tcp` is generic for Tcp/SocksTcp; SocksUdp has the equivalent WebSocket data-frame loop. This covers WebSocket-proxied connections when Wisp wsproxy is used.

## Compatibility pipeline

See [COMPATIBILITY.md](COMPATIBILITY.md). In short: `tun2socks` creates a TUN device and policy routing, builds `PROXY` from the SOCKS5 variables in its wrapper entrypoint, and Neko shares that network namespace. Caddy proxies `/compat` and `/compat/*` to port 8080 without stripping the prefix, matching `NEKO_SERVER_PATH_PREFIX=/compat`. WebRTC UDP ports 52000–52100 are published on `tun2socks`, and Neko advertises `PUBLIC_IP` via `NEKO_WEBRTC_NAT1TO1`.

## Verification status

The following was run while building this repository:

- Rust: `cargo test -p epoxy-server --bins` passes 10 SOCKS5 tests (config parsing, safe logging, address encoding, plus end-to-end round trips against in-process mock SOCKS5 proxies for TCP-with-auth and UDP ASSOCIATE); `cargo build -p epoxy-server` succeeds on stable Rust 1.101.0. The server was started locally with a test config and returned HTTP 200 `:3` for `/`; its startup log showed the egress mode line.
- Frontend: `npm run prepare:scramjet` succeeds (patching Scramjet 1.1.0 and EpoxyTransport 3.0.2); `npm run check` passes Node syntax checks for all JS files; `node scripts/smoke-rewriter.mjs` loads the patched Scramjet 1.1.0 bundle in a Node VM with the pinned Wasm and confirms the internal module exports and a real `rewriteJs` transformation.
- Caddy: `caddy adapt --config infra/caddy/Caddyfile --validate` passes with Caddy 2.11.9 and produces the expected route order (headers, 103 response, reverse proxy) for the shell. A local Caddy test with `respond 103`, `header`, and `reverse_proxy` confirmed the raw HTTP response starts with `HTTP/1.1 103 Early Hints` and the `Link` header, then a `200 OK` with the proxied body. The local demo Caddyfile omits `respond 103` because the development preview proxy returns 500 for 103 responses.
- Browser smoke test (Chromium, local HTTP Caddy + Node web + Rust epoxy-server, direct egress): `/` loaded with `Isolation: on`, the Service Worker registered and controlled the page, three `rewriter-worker.js` workers started, and opening `https://example.com/` returned `200` `text/html` with the "Example Domain" page. This test did not use a SOCKS5 proxy.
- Browser shell check (Chromium, local preview): the redesigned start page showed the blue HyperJet sticker logo and a single rounded search bar with no shortcut tiles, and the rounded app mark appeared in the top bar and favicon. Light and dark themes and the rounded settings sheet were checked visually. Bot-check behaviour was observed live: Discord `/login` loaded, and a proxied page WebSocket to `wss://gateway.discord.gg/?v=10&encoding=json` opened and received the gateway HELLO frame (also verified directly with BareClient); Discord login POST still returned HTTP 400 `captcha-required` with hCaptcha. Instagram rendered "Page isn't available • Instagram" through the proxy with all resources returning 200, while a direct browser on the same machine loaded the Instagram login page; stock Scramjet showed the same error. YouTube home rendered through the custom Service Worker, while direct YouTube watch showed "Sign in to confirm you're not a bot" from the datacenter IP. These site limits are not proxy bugs that HyperJet can bypass; see [CAPTCHA.md](CAPTCHA.md). A synthetic Cloudflare title/text in the proxied iframe displayed the challenge notice with the Compatibility Mode action; `/compat/` served the help page. The challenge notice was not tested against a live Cloudflare challenge.
- Render template: `caddy adapt --config infra/render/Caddyfile --validate` with a test `PORT` and `sh -n infra/render/start.sh` pass; `render.yaml` parses as YAML. The Docker image build and a live Render deployment were not run in this environment.
- Shell: `bash -n scripts/install.sh` and `sh -n infra/compat/entrypoint.sh` pass; the compatibility wrapper was tested with plain `host:port`, URL userinfo, overridden credentials, `PROXY=direct://`, and missing input.
- Compose/Docker: no Docker daemon was available in the development environment. The Dockerfiles and `docker-compose.yml` were not built or started there. Treat Compose builds, Neko/tun2socks, HTTP/3/ACME, BBR, and browser traffic through a real residential SOCKS5 proxy as requiring verification on a Docker-capable VPS.

This verification split is intentional: unit/syntax/template checks run without Docker; deployment checks require a host with Docker, a public domain, and a SOCKS5 endpoint.
