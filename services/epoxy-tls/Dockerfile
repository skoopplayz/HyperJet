FROM rust:1-bookworm AS builder

WORKDIR /src

COPY Cargo.toml Cargo.lock ./
COPY server ./server
COPY wisp ./wisp

RUN cargo build --release --locked -p epoxy-server

FROM debian:bookworm-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd --system --uid 10001 --create-home --shell /usr/sbin/nologin hyperjet \
	&& install -d -o hyperjet -g hyperjet /etc/hyperjet

COPY --from=builder /src/target/release/epoxy-server /usr/local/bin/epoxy-server

USER hyperjet
EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
	CMD curl -fsS --max-time 2 http://127.0.0.1:4000/ >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/epoxy-server"]
CMD ["/etc/hyperjet/config.toml"]
