# Credits, upstream sources, and licenses

HyperJet is built on upstream work by Mercury Workshop and others. The repository keeps the upstream license text in [LICENSE](../LICENSE) and the Scramjet-App license copy in [third_party/Scramjet-App-LICENSE](../third_party/Scramjet-App-LICENSE).

## Upstream projects

| Project | Role in HyperJet | License | Source / reference |
| --- | --- | --- | --- |
| [Scramjet](https://github.com/MercuryWorkshop/scramjet) | Service Worker interception, HTML/CSS/JS rewriter, Wasm rewriter bundle | AGPL-3.0-only (upstream repository; the `v1.1.0` package metadata declares MIT) | Pinned release `v1.1.0` (commit `57ba89e3ffaded81f43cc1597f2e863b15cca6f5`), installed from the release tarball declared in `apps/web/package.json` |
| [Scramjet-App](https://github.com/MercuryWorkshop/Scramjet-App) | Node static server, landing page structure, dependency baseline | AGPL-3.0-only | Commit `f6f83cbc93091e47b9c357eb00ea289828aedf94`; retained license in `third_party/Scramjet-App-LICENSE` |
| [epoxy-tls](https://github.com/MercuryWorkshop/epoxy-tls) | Rust Wisp server (`server/`) and `wisp` crate | AGPL-3.0-only (`server/`); MIT (`wisp/`) | Commit `9cde724aea1a0f5e46b1c962b3d19ca1389af074`; pruned fork with SOCKS5 egress, build metadata decoupled from git, and release profile tuning |
| [EpoxyTransport](https://github.com/MercuryWorkshop/EpoxyTransport) | Browser transport from BareMux to Wisp with Wasm TLS | AGPL-3.0-only | npm `@mercuryworkshop/epoxy-transport@3.0.2` |
| [bare-mux](https://github.com/MercuryWorkshop/bare-mux) | Browser request multiplexer and Service Worker client interface | See upstream repository (the npm package declares no license field) | npm `@mercuryworkshop/bare-mux@2.1.9` |
| [wisp-protocol](https://github.com/MercuryWorkshop/wisp-protocol) | Wisp v2 multiplexing protocol and extensions | CC BY 4.0 (specification); MIT (the `wisp` crate in this fork) | Implemented by `services/epoxy-tls/wisp` and the epoxy server |
| [Neko](https://github.com/m1k1o/neko) | Optional remote Chromium desktop for compatibility mode | Apache-2.0 | Image `ghcr.io/m1k1o/neko/chromium:latest`, configured through environment variables |
| [tun2socks](https://github.com/xjasonlyu/tun2socks) | Routes Neko's network namespace through the residential SOCKS5 proxy | MIT | Image `ghcr.io/xjasonlyu/tun2socks:v2.7.0`, wrapped by `infra/compat/` |
| [Caddy](https://github.com/caddyserver/caddy) | Automatic TLS, HTTP/3, COOP/COEP headers, Early Hints, reverse proxy | Apache-2.0 | Image `caddy:2.11.9`; template validated with Caddy 2.11.9 |
| [tokio-socks](https://github.com/ark0f/tokio-socks) | SOCKS5 TCP client for the Rust server | MIT | Crate `tokio-socks = "0.5.3"` (UDP ASSOCIATE is implemented in HyperJet because 0.5.3 has no UDP API) |

Other Rust and npm dependencies retain their own licenses; see `services/epoxy-tls/Cargo.lock` and `apps/web/package-lock.json` for exact resolved versions.

## HyperJet-specific additions

The following files and behaviour are original to this repository (under AGPL-3.0-only unless noted):

- `services/epoxy-tls/server/src/socks5.rs` — SOCKS5 configuration, TCP egress via `tokio-socks`, RFC 1928 UDP ASSOCIATE, tests.
- SOCKS5 integration in `stream.rs`, `handle/wisp/mod.rs`, and `handle/wsproxy.rs`.
- `apps/web/scripts/prepare-scramjet.mjs` — validates and patches the pinned Scramjet 1.1.0 bundle with an internal module hook for workers, and normalizes EpoxyTransport 3.0.2 request/response header shapes plus plain-object WebSocket headers for `connect()` so proxy WebSockets open.
- `apps/web/public/sw.js`, `public/rewriter-worker.js`, `public/rewrite-host.js`, `public/hyperjet/cache.js`, `public/hyperjet/rewrite-pool.js`, `public/prefetch.js`, `public/config.js`, and the rewritten landing page/server.
- `infra/caddy/Caddyfile`, `infra/epoxy/config.toml`, `infra/compat/` wrapper, `infra/systemd/99-hyperjet-bbr.conf`.
- `docker-compose.yml`, `scripts/install.sh`, `config/*.schema.json`, and documentation.

## License compliance notes

- Scramjet (upstream repository), Scramjet-App, the epoxy server, and EpoxyTransport are AGPL-3.0; the `wisp` crate is MIT. HyperJet is distributed under AGPL-3.0-only, and the upstream notices and source links are kept here. Note that the pinned Scramjet `v1.1.0` tarball's `package.json` declares MIT even though the upstream repository ships AGPL-3.0-only, and bare-mux's npm package declares no license field; review the upstream repositories before redistribution.
- The pinned Scramjet bundle is not committed to this repository. `npm ci` plus `npm run prepare:scramjet` downloads it from the official Mercury Workshop release tarball at Docker build/start time and applies the documented local patch.
- Neko is Apache-2.0 and runs as a separate container image; tun2socks is MIT and is extended by a small wrapper image; Caddy is Apache-2.0 and runs as a separate image. Their license texts are available from their respective projects and container images.
- No warranty is provided. Running an open proxy can violate a hosting provider's terms or local law; deploy responsibly and add access control.
