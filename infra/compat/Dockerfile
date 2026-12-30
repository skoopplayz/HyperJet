# Compatibility-mode sidecar: tun2socks from upstream, plus a tiny wrapper that
# builds PROXY from SOCKS5_URL / SOCKS5_USER / SOCKS5_PASS and then hands off
# to the upstream /entrypoint.sh (which creates the TUN device and policy
# routing). Neko shares this container's network namespace.
FROM ghcr.io/xjasonlyu/tun2socks:v2.7.0

COPY entrypoint.sh /usr/local/bin/hyperjet-compat-entrypoint.sh
RUN chmod 755 /usr/local/bin/hyperjet-compat-entrypoint.sh

# Clear the base image's PROXY=direct:// default. The wrapper must build PROXY
# from SOCKS5_URL; an empty value guarantees it does.
ENV PROXY=""

ENTRYPOINT ["/usr/local/bin/hyperjet-compat-entrypoint.sh"]
