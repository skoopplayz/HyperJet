# Cloudflare, CAPTCHAs, and other site limits

HyperJet does not solve CAPTCHAs or bypass Cloudflare automatically. Proxy pages run inside a Service Worker sandbox and often fail browser checks. This document lists the limits and the practical fallback.

## What happens in normal proxy mode

- Cloudflare Turnstile, reCAPTCHA, hCaptcha, and similar checks can load partially or loop forever inside a proxied page.
- The proxy origin is not the target origin, so challenge tokens, cookies, TLS fingerprints, and browser signals do not match what the target expects.
- Cloudflare can block the VPS IP or datacenter network before any page loads.
- HyperJet detects common challenge pages and widgets in the browser shell. It shows a notice at the top of the page with **Open Compatibility Mode** and **Copy link** actions. It does not try to solve the challenge.
- `/compat/` on a single-container demo (including Render) shows a help page because Neko is not running there.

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
