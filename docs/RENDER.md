# HyperJet on Render

The repository includes a Render Blueprint for a single-container demo called **HyperJet on Render**. The Render service name is `hyperjet-on-render`.

## What it runs

```text
Internet (HTTPS/WSS from Render)
        │
        ▼
Caddy :$PORT  ── /wisp/* ──▶ epoxy-server :4000 (Rust Wisp, direct egress)
        │
        └── everything else ──▶ Node web shell :18080 (Fastify)
```

- `render.yaml` defines the free Docker web service `hyperjet-on-render` with health check `/healthz`.
- `Render.Dockerfile` builds the Rust `epoxy-server`, the Node web shell, and the patched Scramjet bundle into one image. It runs Node and epoxy-server behind Caddy.
- `infra/render/Caddyfile` terminates plain HTTP inside the container on Render's `PORT` (Render handles TLS) and keeps COOP/COEP headers.
- `infra/render/start.sh` starts the three processes and stops them together.
- `.dockerignore` keeps local `node_modules`, Rust `target`, and generated Scramjet files out of the build context.

## Deploy from GitHub

1. Push this repository to GitHub.
2. In the Render dashboard, choose **New → Blueprint**.
3. Connect the repository `skoopplayz/HyperJet` and branch `main`.
4. Render reads `render.yaml`. The service name is `hyperjet-on-render`.
5. Apply the Blueprint and wait for the health check at `/healthz` to pass.

If you prefer the manual form: **New → Web Service**, select the repository, choose **Docker**, set the Dockerfile path to `./Render.Dockerfile`, Docker context to `.`, and health check path to `/healthz`. Do not hard-code a port. Render injects `PORT`; the container's Caddy listens on it.

Open the generated `https://<service>.onrender.com/` URL. The browser shell starts with the blue HyperJet logo, a clean rounded Google-style start page (logo and search only), a rounded address bar, dark mode, and settings.

## Environment variables

| Variable | Needed | Purpose |
| --- | --- | --- |
| `PORT` | automatic | Render sets it. Caddy listens on this port. Do not set it by hand. |
| `HYPERJET_DEMO` | optional | Set to `1` in `render.yaml` to mark the hosted demo. |
| `RUST_LOG` | optional | epoxy-server log level, default `info`. |
| `SOCKS5_URL` | optional | If set in the Render dashboard, epoxy-server sends traffic through that proxy instead of Render direct egress. |
| `SOCKS5_USER` / `SOCKS5_PASS` | optional | Credentials for `SOCKS5_URL`. |

## Limits on Render

- **No compatibility desktop.** Neko needs a TUN device, `NET_ADMIN`, extra UDP ports, and a separate container. A single Render web service cannot provide those. `/compat/` shows a help page instead. Use the full `docker-compose.yml` stack on a VPS for Cloudflare and CAPTCHA sites; see [CAPTCHA.md](CAPTCHA.md).
- **Direct egress by default.** Render IPs are datacenter addresses. Many Cloudflare-protected sites may challenge or block them. Set `SOCKS5_URL` in Render if you want the proxy page to use a residential proxy, but this still does not run the Neko fallback.
- **Free plan sleep.** Free Render web services sleep after inactivity and take time to wake. The first request can be slow.
- **No HTTP/3 or Early Hints in this template.** Render handles the public TLS connection. The container's Caddy speaks HTTP to Render and omits `respond 103`.
- **Not built or deployed in this workspace.** There is no Docker daemon or Render account here. The Render template was checked with Caddy's config validator and shell syntax checks; run the Docker build and Blueprint deploy on Render to confirm it.

## Build and test locally

```bash
docker build -f Render.Dockerfile -t hyperjet-on-render .
docker run --rm -p 10000:10000 -e PORT=10000 hyperjet-on-render
# Open http://localhost:10000/
```

Caddy template check without Docker:

```bash
printf 'PORT=10000\n' > /tmp/hyperjet-render.env
caddy adapt --config infra/render/Caddyfile --validate --envfile /tmp/hyperjet-render.env
```

Add a residential proxy at runtime if needed:

```bash
docker run --rm -p 10000:10000 -e PORT=10000 \
  -e SOCKS5_URL=socks5://203.0.113.20:1080 \
  -e SOCKS5_USER=U -e SOCKS5_PASS=P \
  hyperjet-on-render
```
