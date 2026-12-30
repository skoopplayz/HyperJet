#!/bin/sh
set -eu

# Build tun2socks' PROXY URL from HyperJet's SOCKS5 environment variables.
# The upstream image defaults PROXY=direct://, so it must be replaced whenever
# compatibility mode is enabled. Credentials are never printed.
# The upstream image sets ENV PROXY=direct://, so treat that as unset too.
if [ -z "${PROXY:-}" ] || [ "${PROXY:-}" = "direct://" ]; then
	raw="${COMPAT_SOCKS5_URL:-${SOCKS5_URL:-}}"
	if [ -z "$raw" ]; then
		echo "hyperjet-compat: SOCKS5_URL (or COMPAT_SOCKS5_URL) is required" >&2
		exit 1
	fi

	case "$raw" in
		*://*)
			scheme="${raw%%://*}"
			rest="${raw#*://}"
			;;
		*)
			scheme="socks5"
			rest="$raw"
			;;
	esac
	case "$scheme" in
		socks5 | socks5h) ;;
		*)
			echo "hyperjet-compat: unsupported SOCKS5 scheme: $scheme" >&2
			exit 1
			;;
	esac

	rest="${rest%%\?*}"
	case "$rest" in
		*@*)
			userinfo="${rest%@*}"
			hostport="${rest##*@}"
			;;
		*)
			userinfo=""
			hostport="$rest"
			;;
	esac
	hostport="${hostport%%/*}"
	if [ -z "$hostport" ]; then
		echo "hyperjet-compat: SOCKS5_URL has no host:port" >&2
		exit 1
	fi

	urlencode() {
		printf '%s' "$1" | od -An -v -tx1 | tr -d ' \n' | sed 's/../%&/g'
	}

	if [ -n "${SOCKS5_USER:-}" ] || [ -n "${SOCKS5_PASS:-}" ]; then
		user_enc="$(urlencode "${SOCKS5_USER:-}")"
		pass_enc="$(urlencode "${SOCKS5_PASS:-}")"
		auth="${user_enc}:${pass_enc}@"
	else
		auth="${userinfo:+${userinfo}@}"
	fi

	PROXY="socks5://${auth}${hostport}"
	export PROXY
fi

exec /entrypoint.sh
