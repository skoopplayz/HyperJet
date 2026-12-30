# Compatibility mode (Neko over SOCKS5)

Compatibility mode gives each user a real Chromium desktop for sites that reject Service Worker proxying (for example, Discord login with its hCaptcha requirement, Instagram's "Page isn't available" error inside Scramjet, and YouTube playback bot checks on datacenter IPs). It is optional and disabled by default. It is also the recommended fallback for Cloudflare Turnstile, reCAPTCHA, and hCaptcha checks; HyperJet does not solve CAPTCHAs automatically. See [CAPTCHA.md](CAPTCHA.md) for observed site errors, limits, and setup requirements.

## Cloudflare and CAPTCHA checks

Normal proxy pages run in a Service Worker sandbox and can fail browser checks. The HyperJet shell detects common challenge pages and widgets and shows a notice with **Open Compatibility Mode** and **Copy link** actions. When the compat profile is running, `/compat/` opens the Neko remote Chromium desktop so you can finish the check yourself. You need a residential SOCKS5 proxy and the compatibility profile enabled. Datacenter IPs can still be blocked; no pass is guaranteed. On local and single-container Render deployments without Neko, `/compat/` serves a help page.

## Enable

With the installer:

```bash
sudo bash scripts/install.sh --domain proxy.example.com --email you@example.com \
  --socks5-url socks5://203.0.113.20:1080 --socks5-user U --socks5-pass P \
  --with-compatibility
```

The installer detects `PUBLIC_IP` (or accepts `--public-ip`), generates `NEKO_USER_PASSWORD` and `NEKO_ADMIN_PASSWORD`, and starts the `compat` profile. The service is then available at `https://YOUR_DOMAIN/compat/`; the landing page shows the Compatibility Mode link when `compatibility.enabled` is true (default).

On an existing deployment:

```bash
# Make sure PUBLIC_IP, NEKO_USER_PASSWORD and NEKO_ADMIN_PASSWORD are set in .env
docker compose --profile compat up -d --build
```

Stop only the compatibility containers:

```bash
docker compose --profile compat stop neko tun2socks
```

## Containers and routing

```text
browser ──HTTPS /compat/*──> Caddy ──> tun2socks:8080 (Neko shares this network namespace)
                                            │
                                            └─ TUN/policy routing ─> tun2socks ──SOCKS5──> residential proxy
browser ──UDP 52000-52100──────────────────────────────────────────────┘ (published on tun2socks)
```

- `infra/compat/Dockerfile` extends `ghcr.io/xjasonlyu/tun2socks:v2.7.0` with a wrapper entrypoint.
- The wrapper builds `PROXY` from `COMPAT_SOCKS5_URL` (or `SOCKS5_URL`) and `SOCKS5_USER`/`SOCKS5_PASS`, including percent-encoding credentials for the proxy URL. It treats the base image's default `PROXY=direct://` as unset, then `exec`s the upstream `/entrypoint.sh`.
- The upstream entrypoint creates the TUN device, clones the main routing table, and runs `tun2socks` with the residential SOCKS5 URL as its upstream.
- Neko uses `network_mode: "service:tun2socks"`, so its Chromium traffic and its listening port share the tun2socks namespace. That is why WebRTC ports are published on the `tun2socks` service, not on `neko`.
- Neko is configured with:
  - `NEKO_SERVER_BIND=:8080`
  - `NEKO_SERVER_PATH_PREFIX=/compat`
  - `NEKO_WEBRTC_EPR=52000-52100` and `NEKO_WEBRTC_NAT1TO1=${PUBLIC_IP}`
  - `NEKO_MEMBER_PROVIDER=multiuser`
  - `NEKO_MEMBER_MULTIUSER_USER_PASSWORD` / `NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD`

## Requirements on the host

- `/dev/net/tun` available in the container (`devices: /dev/net/tun:/dev/net/tun`).
- `cap_add: NET_ADMIN` on `tun2socks` (needed by the upstream entrypoint for `ip tuntap`, `ip rule`, and `ip route`).
- UDP ports `52000-52100` open on the VPS firewall and in any cloud security group.
- A public IP that WebRTC clients can reach. NAT 1:1 tells Neko which address to advertise in ICE candidates. If the VPS is behind 1:1 NAT, use the public IP, not the private interface address.
- Enough disk and RAM for the Chromium image and a desktop per active user (the Compose file requests 2 GiB `shm_size`; budget 1–2 GiB RAM per concurrent Neko session in practice).

## Credentials

- Non-admin user: username `neko`, password `NEKO_USER_PASSWORD`.
- Admin user: username `admin`, password `NEKO_ADMIN_PASSWORD`.

`install.sh --with-compatibility` generates random hex passwords and writes them to `.env` (mode 600). Read them on the VPS, for example:

```bash
sudo grep -E '^NEKO_(USER|ADMIN)_PASSWORD=' .env
```

Do not reuse these passwords for other services. Caddy does not add HyperJet authentication to `/compat/`; the Neko login is the only gate.

## Separate SOCKS5 for compatibility

Set `COMPAT_SOCKS5_URL` to use a different residential endpoint for Neko while the Scramjet pipeline uses `SOCKS5_URL`. If `COMPAT_SOCKS5_URL` is empty, compatibility mode reuses `SOCKS5_URL` and the same username/password overrides.

## Caveats

- Compatibility mode runs a full browser with audio/video/CLIPBOARD support; its latency depends on the WebRTC path and the residential proxy. It is intended as a fallback, not the default for all browsing.
- Because Neko shares the tun2socks namespace, its WebRTC media also follows the tunnel and therefore needs SOCKS5 UDP ASSOCIATE support from the provider. Some providers allow TCP CONNECT but block UDP; on those, Neko's video/input stream may fail even though the Scramjet pipeline works over TCP. Verify the provider's UDP behaviour before enabling compatibility mode.
- The Neko image tag is `ghcr.io/m1k1o/neko/chromium:latest`. Pin a digest or release tag in `docker-compose.yml` for reproducible production deployments.
- The `tun2socks` wrapper uses POSIX `sh`, `od`, `tr`, and `sed` (all provided by the Alpine base image). It does not print credentials.
- WebRTC over UDP is independent of Caddy's HTTP/3 listener on UDP 443. If UDP media ports are blocked, Neko may fail to establish video/input.
- The Caddyfile deliberately does not add COOP/COEP headers to `/compat/*`, because Neko's WebRTC/desktop client does not need cross-origin isolation and those headers can interfere with its UI resources.
- Compatibility mode capacity scales with VPS RAM/CPU and public IP reputation; with `SOCKS5_URL` set, the SOCKS5 exit IP is what target sites see (the VPS IP is masked), but browser fingerprint and WebRTC behaviour are Neko/Chromium, not Scramjet. If `SOCKS5_URL` is empty, target sites see the VPS IP directly.
- CAPTCHA checks are interactive. HyperJet shows a fallback notice but never solves CAPTCHAs for you. Sites can still reject a residential proxy or require manual review; see [CAPTCHA.md](CAPTCHA.md).
