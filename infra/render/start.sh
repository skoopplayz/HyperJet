#!/bin/sh
set -eu

echo "[hyperjet] starting web shell on 127.0.0.1:18080"
PORT=18080 HYPERJET_QUIET=1 node /srv/hyperjet/src/index.js &
WEB_PID=$!

cleanup() {
	kill "${CADDY_PID:-}" "$WEB_PID" "${EPOXY_PID:-}" 2>/dev/null || true
}
trap cleanup INT TERM

echo "[hyperjet] starting epoxy-server on 0.0.0.0:4000 (direct egress unless SOCKS5_URL is set)"
RUST_LOG="${RUST_LOG:-info}" epoxy-server /etc/hyperjet/epoxy.toml &
EPOXY_PID=$!

# Wait briefly for the static server so the first request does not hit 502.
i=0
while [ "$i" -lt 30 ]; do
	if curl -fsS --max-time 1 http://127.0.0.1:18080/healthz >/dev/null 2>&1; then
		break
	fi
	i=$((i + 1))
	sleep 1
done

echo "[hyperjet] starting Caddy on port ${PORT:-8080}"
caddy run --config /etc/hyperjet/Caddyfile --adapter caddyfile &
CADDY_PID=$!

# If Caddy exits (the public listener), stop the container.
wait "$CADDY_PID"
