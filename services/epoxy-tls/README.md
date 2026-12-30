# HyperJet epoxy server fork (`services/epoxy-tls`)

This directory is a pruned fork of [MercuryWorkshop/epoxy-tls](https://github.com/MercuryWorkshop/epoxy-tls) (commit `9cde724aea1a0f5e46b1c962b3d19ca1389af074`). It keeps only the Rust workspace members needed for the HyperJet Wisp server:

- `server/` — `epoxy-server`, a Wisp v2 WebSocket server with encrypted transport.
- `wisp/` — the `wisp-mux` library crate.

The client, Wasm build, browser demo, and native C/C++ components of upstream epoxy-tls are not included here; the browser transport is consumed from npm as `@mercuryworkshop/epoxy-transport@3.0.2`.

## HyperJet changes

### SOCKS5 egress (`server/src/socks5.rs`)

- `SOCKS5_URL`, `SOCKS5_USER`, and `SOCKS5_PASS` are read at startup. Accepted `SOCKS5_URL` forms: `socks5://host:port`, `socks5h://host:port`, or `host:port`. Credentials in the URL may be percent-encoded; environment credentials override them.
- TCP streams connect through `tokio_socks::tcp::Socks5Stream` with the destination hostname passed to the proxy (`(&str, u16)` target), so DNS resolves on the proxy side.
- UDP streams use a HyperJet RFC 1928 `UDP ASSOCIATE` implementation because `tokio-socks` 0.5.3 has no UDP API: a TCP control connection performs the handshake, authenticates, sends `UDP ASSOCIATE`, and stays open while datagrams are wrapped/unwrapped with SOCKS5 UDP headers over the relay socket.
- `stream::ClientStream` has new `SocksTcp` and `SocksUdp` variants. `resolve()` hands domains to the SOCKS5 path unchanged after existing host/port/stream-type policy checks; literal IP targets still go through the local IP restrictions. `connect()` branches to SOCKS5 when configured and otherwise keeps the original direct-socket path.
- Wisp handlers (`handle/wisp/mod.rs`) and WSPRoxy handlers (`handle/wsproxy.rs`) relay TCP and UDP for the new stream variants. `copy_fast` is generic over `AsyncRead + AsyncWrite + Unpin`.
- Startup logs state the egress mode and proxy `host:port` plus whether authentication is configured. Credentials and full proxy URLs are never logged.

### Build and packaging

- `rust-toolchain.toml` was removed; the workspace builds on current stable Rust (tested with 1.101.0).
- `server/build.rs` emits the `VERGEN_*` values expected by the server without git/vergen, so builds work from an exported source tree or Docker context.
- Root `Cargo.toml` uses a release profile with `lto = true`, `strip = "symbols"`, `panic = "abort"`, `codegen-units = 1`, and `opt-level = 3`.
- `server/Cargo.toml` adds `tokio-socks = "0.5.3"` and `url = "2.5.4"`, removes the `vergen` build dependency, and sets the license to `AGPL-3.0-only`.
- `Dockerfile` builds `epoxy-server` in a Rust image and runs it as an unprivileged user on Debian slim, with a `/` health check (`:3` non-WebSocket response) and config mounted at `/etc/hyperjet/config.toml`.

The production config is `infra/epoxy/config.toml` at the repository root.

## Build and test

```bash
cargo test -p epoxy-server --bins
cargo build -p epoxy-server
./target/debug/epoxy-server --help
./target/debug/epoxy-server --default-config
```

The tests in `socks5.rs` cover URL parsing, credential override, safe logging, TCP target encoding, SOCKS5 UDP header encoding/decoding, and two in-process mock-proxy round trips: authenticated TCP CONNECT with a domain target, and UDP ASSOCIATE relaying a domain datagram. A handshake against a real external SOCKS5 provider is not part of the tests; run an end-to-end check against the actual provider before production.

## License

AGPL-3.0-only, matching upstream epoxy-tls. See the repository root `LICENSE`.
