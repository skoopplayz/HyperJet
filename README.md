# HyperJet

HyperJet is a deployable framework for a hybrid **Scramjet** web proxy. It keeps Scramjet's encrypted Wasm TLS transport (`epoxy` / Wisp) and adds a faster request pipeline on the browser side, native SOCKS5 residential egress in the Rust Wisp server, and an optional Neko desktop compatibility profile for sites that will not work inside a Service Worker proxy.

The repository is a template: clone it onto a VPS, provide a domain and a SOCKS5 endpoint, run one script, and Caddy exposes HTTPS with HTTP/3 in front of the Node web shell, the Epoxy server, and (optionally) Neko.

![HyperJet architecture](docs/architecture.svg)

## What is different from stock Scramjet

| Area | HyperJet implementation | Where |
| --- | --- | --- |
| Binary assets | The Service Worker checks `request.destination` (`image`, `font`, `audio`, `video`, `track`) and streams bytes directly from `BareClient` / Epoxy Wisp with no HTML/JS rewriter and no full-body buffering. Stock Scramjet is kept as fallback. | `apps/web/public/sw.js` |
| Local edge cache | Cache API holds response bodies; IndexedDB holds metadata and LRU state. Fingerprinted immutable JS and long-lived binary responses are cached locally. Cache hits skip the VPS and the SOCKS5 hop. | `apps/web/public/hyperjet/cache.js` |
| Worker rewriter pool | COOP/COEP headers make the page and Service Worker cross-origin isolated. The HyperJet shell page hosts a pool of dedicated workers that load the pinned Scramjet Wasm rewriter; the Service Worker sends script rewrites to it over a `MessageChannel`. A small `SharedArrayBuffer` holds per-worker busy counters for lock-free slot selection, with a plain-counter fallback. | `apps/web/public/rewriter-worker.js`, `apps/web/public/rewrite-host.js`, `apps/web/public/hyperjet/rewrite-pool.js` |
| Early Hints and prefetch | Caddy emits HTTP `103 Early Hints` with preload links for Scramjet, the Wasm, Epoxy, and BareMux before proxying the HTML shell. `prefetch.js` can warm the Wisp path with a `HEAD` request for any element marked `data-hyperjet-url`. | `infra/caddy/Caddyfile`, `apps/web/public/prefetch.js` |
| HTTP/3 and BBR | Caddy listens with `h3 h2 h1`; the installer optionally enables TCP BBR with the `fq` qdisc. | `infra/caddy/Caddyfile`, `infra/systemd/99-hyperjet-bbr.conf`, `scripts/install.sh` |
| SOCKS5 egress | A fork of the Rust `epoxy-server` sends TCP via `tokio-socks` and UDP via a built-in RFC 1928 `UDP ASSOCIATE` implementation. Hostnames go to the proxy unresolved so DNS happens on the residential side. | `services/epoxy-tls/server/src/socks5.rs`, `stream.rs` |
| Compatibility fallback | An optional Compose profile runs Neko Chromium behind `tun2socks`, using the same SOCKS5 credentials. Reachable at `/compat/` only when the profile is enabled. | `docker-compose.yml`, `infra/compat/` |
| Browser shell | Rounded, minimal top bar with circular icon buttons, a pill address bar, and a clean Google-style start page (logo and search only, no shortcut tiles). Uses the blue HyperJet sticker logo, a rounded app mark/favicon, dark mode, a rounded settings sheet with cache controls, and a challenge notice that points to Compatibility Mode. | `apps/web/public/index.html`, `apps/web/public/index.css`, `apps/web/public/index.js`, `apps/web/public/hyperjet-logo.svg`, `apps/web/public/hyperjet-mark.svg`, `apps/web/public/compat.html` |

These are design changes, not benchmark claims. No comparative benchmark suite is included in this repository; see [docs/architecture.md](docs/architecture.md) for the exact behaviour and limits of each path.

## Repository layout

```text
.
├── apps/web/                 # Scramjet-App based shell, service worker, worker pool, cache, Node static server
│   ├── public/               # config.js, sw.js, rewrite-host.js, hyperjet-logo.svg, compat.html, UI
│   ├── scripts/              # prepare-scramjet.mjs (patch pinned bundle), smoke-rewriter.mjs
│   └── src/index.js          # Fastify static server (COOP/COEP, /epoxy/, /baremux/, /scram/, /healthz)
├── services/epoxy-tls/       # Pruned epoxy-tls fork: Rust Wisp server + wisp-mux crate
├── infra/
│   ├── caddy/Caddyfile       # HTTP/3, COOP/COEP, 103 Early Hints, reverse proxies
│   ├── epoxy/config.toml     # Wisp server configuration
│   ├── compat/               # tun2socks wrapper image for the Neko profile
│   └── systemd/              # BBR sysctl snippet
├── config/                   # JSON Schemas for deployment .env and frontend config
├── docs/                     # architecture, configuration, compatibility, credits, diagram
├── scripts/install.sh        # One-command VPS installer
├── infra/render/             # Caddyfile and start script for the single-container Render demo
├── Render.Dockerfile         # "HyperJet on Render" Docker image
├── render.yaml               # Render Blueprint for the demo service
├── docker-compose.yml
├── .env.example
└── LICENSE                   # AGPL-3.0-only
```

## Quick start

### Requirements

- A Linux VPS with Docker Engine and the Docker Compose plugin.
- A domain whose DNS `A`/`AAAA` record points directly at the VPS. Do not put a CDN reverse proxy (orange cloud) in front, or Caddy's automatic ACME certificate challenge will fail.
- Inbound ports `80/tcp`, `443/tcp`, and `443/udp` open (Caddy uses UDP 443 for HTTP/3 and ACME HTTP validation uses TCP 80).
- A SOCKS5 proxy with a hostname and explicit port. Residential SOCKS5 is strongly recommended; if `SOCKS5_URL` is empty, epoxy-server dials directly from the VPS IP, which is only suitable for local development.
- For the optional compatibility profile: `/dev/net/tun`, the `NET_ADMIN` capability, and UDP ports `52000-52100` reachable for WebRTC.

### One-command install

```bash
git clone https://github.com/skoopplayz/HyperJet.git
cd HyperJet
sudo bash scripts/install.sh \
  --domain proxy.example.com \
  --email you@example.com \
  --socks5-url socks5://203.0.113.20:1080 \
  --socks5-user YOUR_USER \
  --socks5-pass 'YOUR_PASS'
```

Add `--with-compatibility` to also start Neko at `https://proxy.example.com/compat/`. The installer:

1. Checks Docker, Compose, and the daemon.
2. Writes `.env` with mode `600` (backing up an existing `.env` first).
3. Installs `infra/systemd/99-hyperjet-bbr.conf` and tries to activate BBR when run as root (skip with `--no-bbr`; non-root runs only warn).
4. Runs `docker compose up -d --build` (with `--profile compat` when requested).
5. Polls `https://$DOMAIN/healthz` and checks COOP/COEP on `/` (skip with `--skip-health`).

Run `bash scripts/install.sh --help` for all flags and environment fallbacks.

### Manual Compose deployment

```bash
cp .env.example .env
chmod 600 .env
$EDITOR .env                      # set DOMAIN, ACME_EMAIL, SOCKS5_URL and credentials
sudo install -m 644 infra/systemd/99-hyperjet-bbr.conf /etc/sysctl.d/99-hyperjet-bbr.conf
sudo sysctl --system
docker compose up -d --build
docker compose --profile compat up -d --build   # optional compatibility profile
```

Caddy obtains and renews the TLS certificate automatically. The state is kept in the `caddy_data` and `caddy_config` Docker volumes.

Useful commands:

```bash
docker compose ps
docker compose logs -f caddy web epoxy
docker compose pull && docker compose up -d --build
docker compose down
```

Open `https://YOUR_DOMAIN/` in a modern browser. The start page shows the blue HyperJet logo and a single rounded search bar. **Settings → Status** reports `Isolation: on` when the COOP/COEP headers are active. If isolation is off, the rewriter pool still works but falls back to non-shared counters.

## Configuration

Deployment settings live in `.env`; see [config/hyperjet.schema.json](config/hyperjet.schema.json) and [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

| Variable | Required | Purpose |
| --- | --- | --- |
| `DOMAIN` | yes | Public hostname for Caddy and the frontend. |
| `ACME_EMAIL` | yes | ACME account email for automatic TLS. |
| `SOCKS5_URL` | recommended | `socks5://host:port`, `socks5h://host:port`, or `host:port`. Empty means direct VPS egress. |
| `SOCKS5_USER` / `SOCKS5_PASS` | optional | Override credentials embedded in `SOCKS5_URL`. Never logged. |
| `COMPAT_SOCKS5_URL` | optional | Separate SOCKS5 endpoint for Neko; empty reuses `SOCKS5_URL`. |
| `RUST_LOG` | optional | epoxy-server log level/filter (default `info`). |
| `PUBLIC_IP` | compat | Public IP used as Neko's WebRTC NAT 1:1 address. |
| `NEKO_SCREEN` | compat | Neko desktop size (default `1280x720@30`). |
| `NEKO_USER_PASSWORD` / `NEKO_ADMIN_PASSWORD` | compat | Neko member passwords; generated by `install.sh --with-compatibility`. |

### IP masking

HyperJet already masks the VPS IP when `SOCKS5_URL` is set. The Rust `epoxy-server` opens every TCP and UDP stream (including proxied WebSockets and Wisp UDP) through that SOCKS5 proxy, and sends domain names unresolved so DNS also happens on the SOCKS5 side. Target sites see the **SOCKS5 exit IP**, not the VPS IP. No extra code or setting is needed.

When `SOCKS5_URL` is empty (the default for local development and the Render demo), epoxy-server dials directly and target sites see the **VPS/Render IP**. Use a residential SOCKS5 endpoint on a VPS deployment to mask it; the Render container can also use `SOCKS5_URL`, but still cannot run Neko.

Frontend behaviour is controlled by `self.HYPERJET_CONFIG` in `apps/web/public/config.js`, validated by [config/frontend.schema.json](config/frontend.schema.json): proxy prefix, Wisp URL, transport URL, feature flags, cache limits, and the compatibility link.

Important: the proxy has **no authentication layer** by default. Anyone who can reach the domain can use it and consume your SOCKS5 bandwidth. Put an identity-aware proxy or firewall in front for shared deployments.

## Compatibility mode

Sites that hard-block Service Worker sandboxing or strict bot checks can use the optional profile:

```bash
sudo bash scripts/install.sh ... --with-compatibility
# or, after a normal install:
docker compose --profile compat up -d --build
```

How it works:

- The `tun2socks` service creates a TUN device and routes all traffic in its network namespace through `SOCKS5_URL` (or `COMPAT_SOCKS5_URL`).
- Neko joins that namespace with `network_mode: "service:tun2socks"` and serves Chromium under path prefix `/compat`.
- Caddy proxies `/compat` and `/compat/*` to `tun2socks:8080`.
- WebRTC UDP ports `52000-52100` are published on `tun2socks` because Neko shares its namespace.

See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) for credentials, ports, and caveats. Compatibility mode is a full remote browser per user and uses substantially more server RAM than the Scramjet pipeline.

## Cloudflare and CAPTCHA checks

Normal proxy pages run inside a Service Worker and usually cannot finish Cloudflare Turnstile, reCAPTCHA, or hCaptcha checks. HyperJet detects common challenge pages and widgets and shows a notice with **Open Compatibility Mode** and **Copy link** actions. It does **not** solve CAPTCHAs automatically.

For the best chance of passing a check, you need:

- a residential SOCKS5 proxy (`SOCKS5_URL`, `SOCKS5_USER`, `SOCKS5_PASS`);
- the compatibility profile enabled with `scripts/install.sh --with-compatibility` or `docker compose --profile compat up -d --build`;
- `PUBLIC_IP` set and UDP ports `52000-52100` open for Neko's WebRTC stream;
- a SOCKS5 provider that allows UDP ASSOCIATE, not only TCP CONNECT.

Open `/compat/`, sign in to the remote Chromium desktop, and solve the challenge yourself. Datacenter IPs and non-residential proxies can still be blocked, and no proxy can guarantee a CAPTCHA pass. Discord login (hCaptcha required), Instagram's "Page isn't available" error inside Scramjet, and YouTube's "Sign in to confirm you're not a bot" check on datacenter IPs are documented in [docs/CAPTCHA.md](docs/CAPTCHA.md) with their practical fallbacks.

On local and single-container Render deployments, `/compat/` serves a help page because Neko is not running there.

## Deploy the demo to Render

The repository includes a Render Blueprint for the **HyperJet on Render** demo (service name `hyperjet-on-render`).

1. Push this repository to GitHub.
2. In the Render dashboard, choose **New → Blueprint** and connect `skoopplayz/HyperJet` on branch `main`.
3. Apply `render.yaml`. The Dockerfile is `./Render.Dockerfile` and the health check is `/healthz`.
4. Open the generated `https://<service>.onrender.com/` URL.

The Render service runs Caddy, the Node web shell, and the Rust epoxy-server in one container. It uses direct egress unless you set `SOCKS5_URL` in the Render dashboard. It cannot run the Neko compatibility desktop, so CAPTCHA-blocked sites need the full Docker Compose stack on a VPS. Free Render services sleep after inactivity. See [docs/RENDER.md](docs/RENDER.md) for details.

## Limits and operational notes

- **Domain egress and IP rules:** with `SOCKS5_URL` set, epoxy-server sends hostnames to the SOCKS5 proxy for remote DNS. IP allow/block checks in `infra/epoxy/config.toml` only apply to literal IP targets; domain-based policy lists are not DNS-resolved locally.
- **UDP:** Wisp TCP and UDP streams both use SOCKS5 when configured. `tokio-socks` 0.5.x has no UDP API, so HyperJet implements `UDP ASSOCIATE` itself and keeps the TCP control connection alive for the lifetime of the UDP association.
- **Caching scope:** the persistent cache covers binary media destinations and same-origin scripts whose URL looks fingerprinted and whose response is cacheable (`no-store`, `private`, `no-cache`, `Vary: *`, and `Set-Cookie` are rejected). Documents, CSS, and mutable entry scripts keep using stock Scramjet and are not cached by HyperJet.
- **Early Hints:** only `/` and `/index.html` emit `103`. Proxied page responses are generated by the Service Worker and are outside Caddy's reach.
- **HTTP/3:** requires UDP 443 to be open end to end. Clients that cannot use QUIC fall back to HTTP/2 or HTTP/1.1 through Caddy.
- **BBR:** requires a kernel with the `tcp_bbr` module and root permission. OpenVZ/containerized VPS kernels may not allow changing TCP congestion control; the installer warns instead of failing.
- **CAPTCHA checks:** HyperJet does not solve CAPTCHAs. Normal proxy pages can fail Cloudflare Turnstile, reCAPTCHA, and hCaptcha; use Compatibility Mode on a full VPS with a residential SOCKS5 proxy and solve the check yourself. The Render demo cannot run Compatibility Mode. See [docs/CAPTCHA.md](docs/CAPTCHA.md).
- **Rewriter compatibility:** `apps/web/scripts/prepare-scramjet.mjs` pins Scramjet `1.1.0` and EpoxyTransport `3.0.2`, checks exact internal markers, and patches them. The Scramjet patch exposes an internal module hook for the rewriter workers. The EpoxyTransport patches accept plain-object request headers, return response headers as a map that Scramjet can read, and convert plain-object WebSocket headers into the iterable form that EpoxyTransport `connect()` expects (without this, proxied WebSockets stay in `CONNECTING`). Upgrading either package requires updating that script and `public/rewriter-worker.js` together. `config.js` adds a version query to the transport URL (`?v=4`) so browsers do not keep using a stale cached transport module.
- **No Docker in CI here:** Dockerfile and Compose files are provided as templates. Build and run them on a Docker-capable host; see [docs/architecture.md](docs/architecture.md#verification-status) for which checks were run locally.

## Development

Backend (Rust 1.85+ or current stable):

```bash
cd services/epoxy-tls
cargo test -p epoxy-server --bins
cargo build -p epoxy-server
./target/debug/epoxy-server --help
```

Frontend (Node 20+):

```bash
cd apps/web
npm ci --ignore-scripts
npm run prepare:scramjet
npm run check
node scripts/smoke-rewriter.mjs
npm start                       # static server on :8080; needs epoxy-server + a Wisp endpoint for real browsing
```

Caddy template check (requires the `caddy` binary):

```bash
printf 'DOMAIN=proxy.example.com\nACME_EMAIL=ops@example.com\n' > /tmp/hj.env
caddy adapt --config infra/caddy/Caddyfile --validate --envfile /tmp/hj.env
```

Local direct-egress run (no SOCKS5):

```bash
docker compose up -d --build
# Proxy traffic will leave from the VPS IP; use only for testing.
```

## Documentation

- [Architecture and verification status](docs/architecture.md)
- [Configuration reference](docs/CONFIGURATION.md)
- [Compatibility mode](docs/COMPATIBILITY.md)
- [Cloudflare, CAPTCHA, and site limits](docs/CAPTCHA.md)
- [HyperJet on Render](docs/RENDER.md)
- [Credits and upstream licenses](docs/CREDITS.md)
- [Deployment schema](config/hyperjet.schema.json) and [frontend schema](config/frontend.schema.json)

## Credits and license

HyperJet builds directly on Mercury Workshop's [Scramjet](https://github.com/MercuryWorkshop/scramjet), [Scramjet-App](https://github.com/MercuryWorkshop/Scramjet-App), [epoxy-tls](https://github.com/MercuryWorkshop/epoxy-tls), [EpoxyTransport](https://github.com/MercuryWorkshop/EpoxyTransport), and the Wisp protocol, plus [m1k1o/neko](https://github.com/m1k1o/neko), [tun2socks](https://github.com/xjasonlyu/tun2socks), and [Caddy](https://github.com/caddyserver/caddy). See [docs/CREDITS.md](docs/CREDITS.md).

HyperJet is licensed under AGPL-3.0-only, matching upstream Scramjet-App and the epoxy server. See [LICENSE](LICENSE) and [docs/CREDITS.md](docs/CREDITS.md) for the license of each upstream component.
