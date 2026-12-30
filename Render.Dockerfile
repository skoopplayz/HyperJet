# syntax=docker/dockerfile:1
#
# Single-container demo for Render ("HyperJet on Render").
# Stages:
#   1. Build the Rust epoxy-server Wisp backend.
#   2. Build the Node web shell and prepare the patched Scramjet bundle.
#   3. Copy the Caddy server binary.
#   4. Final image runs Node (port 18080) and epoxy-server (port 4000) behind
#      Caddy on Render's $PORT.

FROM rust:1-bookworm AS epoxy-builder
WORKDIR /src
COPY services/epoxy-tls/Cargo.toml services/epoxy-tls/Cargo.lock ./
COPY services/epoxy-tls/server ./server
COPY services/epoxy-tls/wisp ./wisp
RUN cargo build --release --locked -p epoxy-server

FROM node:24-bookworm-slim AS web-builder
WORKDIR /app
COPY apps/web/package.json apps/web/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY apps/web/ ./
RUN npm run prepare:scramjet

FROM caddy:2.11.9 AS caddy-bin

FROM node:24-bookworm-slim
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl \
	&& rm -rf /var/lib/apt/lists/*

COPY --from=caddy-bin /usr/bin/caddy /usr/local/bin/caddy
COPY --from=epoxy-builder /src/target/release/epoxy-server /usr/local/bin/epoxy-server

WORKDIR /srv/hyperjet
COPY --from=web-builder /app/package.json ./package.json
COPY --from=web-builder /app/node_modules ./node_modules
COPY --from=web-builder /app/public ./public
COPY --from=web-builder /app/src ./src

COPY infra/epoxy/config.toml /etc/hyperjet/epoxy.toml
COPY infra/render/Caddyfile /etc/hyperjet/Caddyfile
COPY infra/render/start.sh /usr/local/bin/hyperjet-start
RUN chmod +x /usr/local/bin/hyperjet-start

ENV NODE_ENV=production
ENV HOME=/tmp
USER node

# Render injects PORT. Caddy listens on it; Node listens internally on 18080.
EXPOSE 10000

CMD ["/usr/local/bin/hyperjet-start"]
