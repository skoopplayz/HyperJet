# Cloudflare, CAPTCHAs, and other site limits

HyperJet does not solve CAPTCHAs or bypass Cloudflare automatically. Proxy pages run inside a Service Worker sandbox and often fail browser checks. This document lists the limits, observed site errors, and the practical fallback.

## What happens in normal proxy mode

- Cloudflare Turnstile, reCAPTCHA, hCaptcha, and similar checks can load partially or loop forever inside a proxied page.
- The proxy origin is not the target origin, so challenge tokens, cookies, TLS fingerprints, and browser signals do not match what the target expects.
- Cloudflare can block the VPS IP or datacenter network before any page loads.
- HyperJet detects common challenge pages and widgets in the browser shell. It shows a notice at the top of the page with **Open Compatibility Mode** and **Copy link** actions. It does not try to solve the challenge.
- Hard auth walls (`accounts.google.com` and `accounts.spotify.com/login`) and repeated HTTP 403/503 replies on auth routes trigger the branded error card and an automatic Compatibility Mode handoff countdown. The error card also lists **Open in Neko Compatibility Mode**.
- `/compat/` on a single-container demo (including Render) shows a help page because Neko is not running there.

## Observed site errors and why they happen

These were reproduced against the local HyperJet preview with direct egress (datacenter IP). The general cause is site-side bot/identity checks, not a single broken proxy setting.

| Site | What happens | Cause | Practical fallback |
| --- | --- | --- | --- |
| Discord | The login page loads and the gateway WebSocket connects, but clicking **Log In** fails. `POST https://discord.com/api/v9/auth/login` returns HTTP 400 with `captcha_key: ["captcha-required"]`, `captcha_service: "hcaptcha"`. | Discord requires an hCaptcha token plus fingerprint/IP checks on login. A Service Worker proxy page cannot complete that challenge reliably. (A separate WebSocket header bug was fixed in `prepare-scramjet.mjs`, so gateway connections now open.) | Use **Compatibility Mode** (real Chromium over residential SOCKS5) to log in, or log in outside the proxy. Do not expect password-only login through the proxy page. |
| Instagram | The proxied page renders "Page isn't available • Instagram" (Polaris error route). Network resources return 200. | Instagram rejects the proxied request/client context. The same error occurs with stock Scramjet, and a direct browser on the same machine loads the login page normally. | Use **Compatibility Mode** with residential SOCKS5, or open Instagram directly. |
| YouTube | The home page can load through the proxy, but watch pages may stall or show "Sign in to confirm you're not a bot". Some endpoints return 403. | YouTube bot-checks the datacenter/proxy IP and request fingerprint. A direct browser on the same datacenter IP also showed "Sign in to confirm you're not a bot" on the watch page. | Use residential SOCKS5 for cleaner IP reputation and **Compatibility Mode** for playback; a proxy cannot guarantee YouTube playback. |
| Cloudflare-protected sites | Turnstile loops, "Verify you are human", or a block page. | Target origin, TLS fingerprint, and challenge token do not match the proxy page; datacenter IPs are often blocked. | Full VPS with Compatibility Mode and residential SOCKS5; solve the challenge yourself. |

The **IP masking** rule is separate from these blocks: with `SOCKS5_URL` set, target sites see the SOCKS5 exit IP (not the VPS IP); with it empty, they see the VPS/Render IP directly. Masking the IP improves reputation but does not remove CAPTCHA or site-side client checks.

## Solution: Compatibility Mode on a full VPS

Compatibility Mode runs a real Chromium desktop (Neko) in a separate container. Its network namespace sends traffic through the same residential SOCKS5 proxy. You can open the site there and solve the check yourself.

### What you need

- A Linux VPS with Docker Engine and the Docker Compose plugin.
- A public domain that points at the VPS, and ports 80/tcp, 443/tcp, 443/udp open.
- A residential SOCKS5 proxy with a hostname and explicit port, plus its username and password. Datacenter proxies have a much higher block rate.
- `/dev/net/tun` and `NET_ADMIN` available to the `tun2socks` container, which the Compose file requests.
- UDP ports `52000-52100` open for Neko's WebRTC stream.
- `PUBLIC_IP` set to the VPS public address, with 1:1 NAT or a directly reachable address.
- Enough RAM: budget 1–2 GiB per active remote desktop session.
- A SOCKS5 provider that supports UDP ASSOCIATE for Neko's WebRTC media. TCP-only providers can make the remote desktop stream fail.

### Enable it

One-command install:

```bash
sudo bash scripts/install.sh \
  --domain proxy.example.com \
  --email you@example.com \
  --socks5-url socks5://203.0.113.20:1080 \
  --socks5-user YOUR_USER \
  --socks5-pass 'YOUR_PASS' \
  --with-compatibility
```

Or add it to an existing deployment:

```bash
# Make sure PUBLIC_IP, NEKO_USER_PASSWORD and NEKO_ADMIN_PASSWORD are set in .env
docker compose --profile compat up -d --build
```

Read the generated Neko passwords:

```bash
sudo grep -E '^NEKO_(USER|ADMIN)_PASSWORD=' .env
```

### Use it

1. Open `https://YOUR_DOMAIN/compat/`.
2. Log in as `neko` (or `admin`) with the password from `.env`.
3. Open the blocked site inside the remote Chromium window.
4. Complete the Cloudflare or CAPTCHA check yourself.
5. Keep that remote session open while you use the site. The challenge cookie stays in the remote browser.

The HyperJet notice bar's **Copy link** button copies the current target URL so you can paste it into Neko.

## Limitations that remain

| Limit | Effect | Best available solution |
| --- | --- | --- |
| Cloudflare challenge or Turnstile | Proxy page loops, fails, or shows "Verify you are human". | Compatibility Mode with residential SOCKS5; solve interactively in Neko. |
| reCAPTCHA / hCaptcha | Widget may not load or token check fails in the proxy page. | Same as above. |
| Datacenter IP block | Site returns 403 or a block page. | Residential SOCKS5; `COMPAT_SOCKS5_URL` to give Neko a different proxy. |
| Strict browser fingerprinting | Login or checkout rejects the Service Worker sandbox. | Compatibility Mode; solve in a full Chromium desktop. |
| WebRTC or UDP-only apps | May fail in the proxy page. | Compatibility Mode, provided the SOCKS5 provider allows UDP ASSOCIATE. |
| Single Render container | No Neko desktop, no TUN device, direct egress only. | Use the full Docker Compose stack on a VPS for CAPTCHA sites. |
| No guarantee | Sites can still block a residential proxy or require manual review. | Try another residential endpoint or use the site normally in your own browser. |

HyperJet does not automate CAPTCHA solving. Respect each site's terms and local law.

See [COMPATIBILITY.md](COMPATIBILITY.md) for the container layout and credentials, and [RENDER.md](RENDER.md) for the hosted demo limits.
