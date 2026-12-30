#!/usr/bin/env bash
# HyperJet one-command installer for a fresh Ubuntu/Debian VPS.
#
# What it does:
#   1. Checks Docker + Compose and basic host prerequisites.
#   2. Writes .env (mode 600) from flags or environment variables.
#   3. Enables TCP BBR + fq qdisc (unless --no-bbr or not root).
#   4. Builds and starts the Compose stack.
#   5. Waits for the HTTPS health endpoint and verifies COOP/COEP headers.
#
# Usage:
#   sudo bash scripts/install.sh --domain proxy.example.com --email you@example.com \
#        --socks5-url socks5://203.0.113.20:1080 [--socks5-user U --socks5-pass P] \
#        [--with-compatibility] [--public-ip 203.0.113.10]
#
# Flags not given fall back to HYPERJET_DOMAIN, HYPERJET_EMAIL,
# HYPERJET_SOCKS5_URL, HYPERJET_SOCKS5_USER, HYPERJET_SOCKS5_PASS,
# PUBLIC_IP, or interactive prompts.

set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

DOMAIN="${HYPERJET_DOMAIN:-}"
ACME_EMAIL="${HYPERJET_EMAIL:-}"
SOCKS5_URL="${HYPERJET_SOCKS5_URL:-}"
SOCKS5_USER="${HYPERJET_SOCKS5_USER:-}"
SOCKS5_PASS="${HYPERJET_SOCKS5_PASS:-}"
PUBLIC_IP="${PUBLIC_IP:-}"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env}"
WITH_COMPAT=0
ENABLE_BBR=1
SKIP_HEALTH=0
NEKO_USER_PASSWORD="${NEKO_USER_PASSWORD:-}"
NEKO_ADMIN_PASSWORD="${NEKO_ADMIN_PASSWORD:-}"
NEKO_SCREEN="${NEKO_SCREEN:-1280x720@30}"
COMPAT_SOCKS5_URL="${COMPAT_SOCKS5_URL:-}"
RUST_LOG="${RUST_LOG:-info}"

usage() {
	cat <<'EOF'
HyperJet installer

Required:
  --domain <host>          Public DNS name pointing at this VPS (for Caddy ACME + HTTP/3)
  --email <address>        ACME account email

SOCKS5 egress (recommended; required for compatibility mode unless
COMPAT_SOCKS5_URL is set):
  --socks5-url <url>       socks5://host:port, socks5h://host:port, or host:port
  --socks5-user <user>     Optional username override
  --socks5-pass <pass>     Optional password override

Optional:
  --with-compatibility     Enable the Neko + tun2socks Compose profile
  --public-ip <ip>         Public IP for Neko WebRTC NAT 1:1 (auto-detected if omitted)
  --env-file <path>        .env output path (default: repo root .env)
  --no-bbr                 Do not install/enable TCP BBR sysctl settings
  --skip-health            Do not wait for the HTTPS health check
  -h, --help               Show this help

Environment fallbacks: HYPERJET_DOMAIN, HYPERJET_EMAIL, HYPERJET_SOCKS5_URL,
HYPERJET_SOCKS5_USER, HYPERJET_SOCKS5_PASS, PUBLIC_IP, COMPAT_SOCKS5_URL.

Examples:
  sudo bash scripts/install.sh --domain proxy.example.com --email ops@example.com \
    --socks5-url socks5://203.0.113.20:1080 --socks5-user alice --socks5-pass 'secret'

  sudo bash scripts/install.sh --domain proxy.example.com --email ops@example.com \
    --socks5-url socks5://203.0.113.20:1080 --with-compatibility
EOF
}

die() {
	echo "error: $*" >&2
	exit 1
}

warn() {
	echo "warning: $*" >&2
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--domain)
			DOMAIN="${2:-}"; shift 2 ;;
		--email | --acme-email)
			ACME_EMAIL="${2:-}"; shift 2 ;;
		--socks5-url)
			SOCKS5_URL="${2:-}"; shift 2 ;;
		--socks5-user)
			SOCKS5_USER="${2:-}"; shift 2 ;;
		--socks5-pass)
			SOCKS5_PASS="${2:-}"; shift 2 ;;
		--with-compatibility | --compat)
			WITH_COMPAT=1; shift ;;
		--public-ip)
			PUBLIC_IP="${2:-}"; shift 2 ;;
		--env-file)
			ENV_FILE="${2:-}"; shift 2 ;;
		--no-bbr)
			ENABLE_BBR=0; shift ;;
		--skip-health)
			SKIP_HEALTH=1; shift ;;
		-h | --help)
			usage; exit 0 ;;
		*)
			die "unknown option: $1 (use --help)" ;;
	esac
done

if [[ ! -f "$ROOT_DIR/docker-compose.yml" ]]; then
	die "run this script from a HyperJet checkout (docker-compose.yml not found)"
fi

if [[ -z "$DOMAIN" && -t 0 ]]; then
	read -r -p "Public domain (e.g. proxy.example.com): " DOMAIN
fi
if [[ -z "$ACME_EMAIL" && -t 0 ]]; then
	read -r -p "ACME email: " ACME_EMAIL
fi
[[ -n "$DOMAIN" ]] || die "--domain is required"
[[ -n "$ACME_EMAIL" ]] || die "--email is required"

DOMAIN="${DOMAIN#http://}"
DOMAIN="${DOMAIN#https://}"
DOMAIN="${DOMAIN%%/*}"
[[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ && "$DOMAIN" == *.* ]] || die "invalid domain: $DOMAIN"
[[ "$ACME_EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || die "invalid ACME email: $ACME_EMAIL"

if [[ -n "$SOCKS5_URL" ]]; then
	[[ "$SOCKS5_URL" =~ ^(socks5h?://)?[^[:space:]]+:[0-9]+/?$ ]] || die "--socks5-url must look like socks5://host:port or host:port (explicit port required)"
	if [[ ! "$SOCKS5_URL" =~ ^socks5h?:// ]]; then
		SOCKS5_URL="socks5://$SOCKS5_URL"
	fi
	SOCKS5_URL="${SOCKS5_URL%/}"
else
	warn "SOCKS5_URL is empty: epoxy-server will connect directly from the VPS IP (development only)."
	if [[ "$WITH_COMPAT" -eq 1 && -z "$COMPAT_SOCKS5_URL" ]]; then
		die "--with-compatibility needs --socks5-url (or COMPAT_SOCKS5_URL)"
	fi
fi

if ! command -v docker >/dev/null 2>&1; then
	die "docker is not installed. Install Docker Engine + Compose plugin first (https://docs.docker.com/engine/install/)."
fi
if docker compose version >/dev/null 2>&1; then
	COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
	COMPOSE=(docker-compose)
else
	die "Docker Compose plugin not found (need 'docker compose' or 'docker-compose')."
fi

if ! docker info >/dev/null 2>&1; then
	die "cannot talk to the Docker daemon. Run with sudo or add this user to the docker group."
fi

gen_password() {
	if command -v openssl >/dev/null 2>&1; then
		openssl rand -hex 16
	else
		head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'
	fi
}

if [[ "$WITH_COMPAT" -eq 1 ]]; then
	if [[ -z "$PUBLIC_IP" ]]; then
		PUBLIC_IP="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
	fi
	if [[ -z "$PUBLIC_IP" ]]; then
		die "could not detect PUBLIC_IP; pass --public-ip so Neko WebRTC candidates are reachable"
	fi
	[[ -n "$NEKO_USER_PASSWORD" ]] || NEKO_USER_PASSWORD="$(gen_password)"
	[[ -n "$NEKO_ADMIN_PASSWORD" ]] || NEKO_ADMIN_PASSWORD="$(gen_password)"
fi

# Escape a value for a double-quoted Compose .env entry. Values with newlines
# or NUL bytes are rejected because dotenv cannot represent them safely.
env_quote() {
	local value="$1"
	if [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]]; then
		die "environment values must not contain newlines"
	fi
	# Single-quoted Compose dotenv values are literal (no interpolation).
	if [[ "$value" != *"'"* ]]; then
		printf "'%s'" "$value"
		return
	fi
	# Rare fallback for values containing a single quote: double-quote and
	# escape backslash, double quote, and dollar sign for Compose dotenv.
	value="${value//\\/\\\\}"
	value="${value//\"/\\\"}"
	value="${value//\$/\\\$}"
	printf '"%s"' "$value"
}

write_env() {
	local target="$1"
	local tmp
	tmp="$(mktemp "${target}.tmp.XXXXXX")"
	chmod 600 "$tmp"
	{
		echo "# Generated by scripts/install.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ)."
		echo "# Contains secrets (SOCKS5 credentials, Neko passwords); keep mode 600."
		echo
		echo "DOMAIN=$(env_quote "$DOMAIN")"
		echo "ACME_EMAIL=$(env_quote "$ACME_EMAIL")"
		echo
		echo "SOCKS5_URL=$(env_quote "$SOCKS5_URL")"
		echo "SOCKS5_USER=$(env_quote "$SOCKS5_USER")"
		echo "SOCKS5_PASS=$(env_quote "$SOCKS5_PASS")"
		echo "COMPAT_SOCKS5_URL=$(env_quote "$COMPAT_SOCKS5_URL")"
		echo "RUST_LOG=$(env_quote "$RUST_LOG")"
		echo
		echo "PUBLIC_IP=$(env_quote "${PUBLIC_IP:-}")"
		echo "NEKO_SCREEN=$(env_quote "$NEKO_SCREEN")"
		echo "NEKO_USER_PASSWORD=$(env_quote "${NEKO_USER_PASSWORD:-}")"
		echo "NEKO_ADMIN_PASSWORD=$(env_quote "${NEKO_ADMIN_PASSWORD:-}")"
	} >"$tmp"
	mv "$tmp" "$target"
	chmod 600 "$target"
}

if [[ -f "$ENV_FILE" ]]; then
	backup="${ENV_FILE}.bak.$(date -u +%Y%m%dT%H%M%SZ)"
	cp -p "$ENV_FILE" "$backup"
	chmod 600 "$backup"
	echo "Backed up existing .env to $backup"
fi

write_env "$ENV_FILE"
echo "Wrote $(basename "$ENV_FILE") (mode 600)"

configure_bbr() {
	[[ "$ENABLE_BBR" -eq 1 ]] || {
		echo "Skipping BBR setup (--no-bbr)."
		return
	}
	local src="$ROOT_DIR/infra/systemd/99-hyperjet-bbr.conf"
	[[ -f "$src" ]] || {
		warn "missing $src; skipping BBR"
		return
	}
	if [[ "$(id -u)" -ne 0 ]]; then
		warn "not root: skipping /etc/sysctl.d BBR setup. Copy $src to /etc/sysctl.d/ and run 'sysctl --system' as root."
		return
	fi
	command -v sysctl >/dev/null 2>&1 || {
		warn "sysctl not found; skipping BBR"
		return
	}
	if command -v modprobe >/dev/null 2>&1; then
		modprobe tcp_bbr 2>/dev/null || warn "could not load tcp_bbr module (kernel may lack BBR or be containerized)"
	fi
	install -m 644 "$src" /etc/sysctl.d/99-hyperjet-bbr.conf
	if sysctl --system >/dev/null 2>&1 || sysctl -p /etc/sysctl.d/99-hyperjet-bbr.conf >/dev/null 2>&1; then
		local cc
		cc="$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || true)"
		if [[ "$cc" == "bbr" ]]; then
			echo "TCP BBR enabled (qdisc: $(sysctl -n net.core.default_qdisc 2>/dev/null || echo unknown))"
		else
			warn "sysctl applied but tcp_congestion_control is '${cc:-unknown}', not bbr. The kernel or VPS may not support BBR."
		fi
	else
		warn "could not apply sysctl settings (common on OpenVZ/containers). BBR was not enabled."
	fi
}

configure_bbr

UP_ARGS=(--env-file "$ENV_FILE" up -d --build)
if [[ "$WITH_COMPAT" -eq 1 ]]; then
	UP_ARGS=(--env-file "$ENV_FILE" --profile compat up -d --build)
fi

echo "Building and starting HyperJet containers..."
"${COMPOSE[@]}" "${UP_ARGS[@]}"

if [[ "$SKIP_HEALTH" -eq 0 ]]; then
	echo "Waiting for https://$DOMAIN/healthz (TLS certificate issuance can take a little while)..."
	healthy=0
	for _ in $(seq 1 30); do
		if curl -fsS --max-time 5 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/healthz" >/dev/null 2>&1; then
			healthy=1
			break
		fi
		sleep 4
	done
	if [[ "$healthy" -ne 1 ]]; then
		warn "health check did not pass yet. Check DNS for $DOMAIN, ports 80/tcp, 443/tcp, 443/udp, and run:"
		echo "  ${COMPOSE[*]} --env-file \"$ENV_FILE\" logs --tail=80 caddy web epoxy" >&2
		exit 1
	fi
	echo "Health check passed: https://$DOMAIN/healthz"

	if command -v curl >/dev/null 2>&1; then
		headers="$(curl -fsSI --max-time 8 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/" 2>/dev/null || true)"
		if grep -qi '^cross-origin-opener-policy: same-origin-allow-popups' <<<"$headers" && grep -qi '^cross-origin-embedder-policy: credentialless' <<<"$headers"; then
			echo "COOP/COEP headers verified on / (same-origin-allow-popups + credentialless)."
		else
			warn "could not verify COOP/COEP headers on /; check 'curl -I https://$DOMAIN/'."
		fi
	fi
fi

echo
echo "HyperJet is up."
echo "  URL:        https://$DOMAIN"
echo "  Egress:     $([[ -n "$SOCKS5_URL" ]] && echo "SOCKS5 (residential)" || echo "DIRECT VPS (development only)")"
if [[ "$WITH_COMPAT" -eq 1 ]]; then
	echo "  Compat:     enabled at https://$DOMAIN/compat/ (Neko user password: see $ENV_FILE)"
else
	echo "  Compat:     disabled (add --with-compatibility and rerun to enable)"
fi
echo "  Next:       open the URL; DNS must already point at this VPS."
