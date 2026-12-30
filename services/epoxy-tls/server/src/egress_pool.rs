//! Free SOCKS5 egress pool (proxifly/free-proxy-list).
//!
//! Optional fallback egress for HyperJet when no paid SOCKS5 proxy is set, or
//! when the configured primary proxy fails. A background Tokio task downloads
//! the public SOCKS5 list, probes every node (SOCKS5 handshake + CONNECT to a
//! small check target), keeps the fastest healthy nodes in memory, and rotates
//! through them round-robin. All proxied HTTPS traffic stays end-to-end
//! encrypted inside TLS from Epoxy/Wasm, so a public node only sees ciphertext.
//!
//! Environment:
//! - `FREE_POOL_ENABLED=true`        enable the pool
//! - `FREE_POOL_URL`                 list URL (default: proxifly socks5 data.txt)
//! - `FREE_POOL_REFRESH_SECS`        refresh interval (default 1800)
//! - `FREE_POOL_MAX`                 healthy nodes kept warm (default 24)
//! - `FREE_POOL_CANDIDATES`          first N list entries probed (default 150)
//! - `FREE_POOL_TIMEOUT_MS`          per-node probe timeout (default 2500)
//! - `FREE_POOL_CONCURRENCY`         parallel probes (default 24)
//! - `FREE_POOL_CHECK_TARGET`        `host:port` for the CONNECT probe (default example.com:80)
//! - `FREE_POOL_STICKY_SECS`         per-domain sticky egress time (default 600)

use std::{
	collections::HashMap,
	env,
	io,
	sync::{
		atomic::{AtomicU64, AtomicUsize, Ordering},
		Arc,
	},
	time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use futures_util::{stream, StreamExt};
use log::{debug, info, warn};
use tokio::{
	io::{AsyncReadExt, AsyncWriteExt},
	net::TcpStream,
	sync::RwLock,
};
use tokio_rustls::{
	rustls::{pki_types::ServerName, ClientConfig, RootCertStore},
	TlsConnector,
};

pub const DEFAULT_LIST_URL: &str = "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt";
const SYSTEM_ROOTS: &str = "/etc/ssl/certs/ca-certificates.crt";
const MAX_LIST_BYTES: usize = 8 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

lazy_static::lazy_static! {
	/// `Some` when `FREE_POOL_ENABLED=true`. Read once at startup.
	pub static ref POOL: Option<Arc<EgressPool>> = EgressPool::from_env();
}

/// True when the free egress pool is enabled.
pub fn pool_enabled() -> bool {
	POOL.is_some()
}

/// One healthy public SOCKS5 node.
#[derive(Debug, Clone)]
pub struct PoolProxy {
	pub host: String,
	pub port: u16,
	pub latency_ms: u64,
}

impl PoolProxy {
	pub fn describe(&self) -> String {
		format!("{}:{} ({} ms)", self.host, self.port, self.latency_ms)
	}
}

/// Pool settings read from the process environment.
#[derive(Debug, Clone)]
pub struct PoolConfig {
	pub list_url: String,
	pub refresh: Duration,
	pub max_pool: usize,
	pub candidates: usize,
	pub probe_timeout: Duration,
	pub concurrency: usize,
	pub check_target: String,
	/// How long a hostname stays pinned to one pooled proxy node.
	pub sticky_ttl: Duration,
}

fn env_parse<T: std::str::FromStr>(name: &str, default: T) -> T {
	match env::var(name) {
		Ok(raw) => raw.trim().parse::<T>().unwrap_or(default),
		Err(_) => default,
	}
}

impl PoolConfig {
	pub fn from_env() -> Self {
		Self {
			list_url: env::var("FREE_POOL_URL")
				.ok()
				.filter(|value| !value.trim().is_empty())
				.unwrap_or_else(|| DEFAULT_LIST_URL.to_string()),
			refresh: Duration::from_secs(env_parse("FREE_POOL_REFRESH_SECS", 1800u64).max(30)),
			max_pool: env_parse("FREE_POOL_MAX", 24usize).clamp(1, 256),
			candidates: env_parse("FREE_POOL_CANDIDATES", 150usize).clamp(1, 2000),
			probe_timeout: Duration::from_millis(
				env_parse("FREE_POOL_TIMEOUT_MS", 2500u64).clamp(200, 15000),
			),
			concurrency: env_parse("FREE_POOL_CONCURRENCY", 24usize).clamp(1, 128),
			check_target: env::var("FREE_POOL_CHECK_TARGET")
				.ok()
				.filter(|value| value.contains(':'))
				.unwrap_or_else(|| "example.com:80".to_string()),
			sticky_ttl: Duration::from_secs(
				env_parse("FREE_POOL_STICKY_SECS", 600u64).clamp(30, 86_400),
			),
		}
	}
}

#[derive(Debug, Clone)]
struct StickyEntry {
	proxy: PoolProxy,
	expires_at: Instant,
}

fn normalize_host(host: &str) -> String {
	host.trim().trim_end_matches('.').to_ascii_lowercase()
}

/// Warm in-memory pool of healthy public SOCKS5 nodes.
pub struct EgressPool {
	config: PoolConfig,
	proxies: RwLock<Vec<PoolProxy>>,
	sticky: RwLock<HashMap<String, StickyEntry>>,
	cursor: AtomicUsize,
	refreshes: AtomicU64,
	failures: AtomicU64,
}

impl EgressPool {
	/// Build the pool when `FREE_POOL_ENABLED=true`.
	pub fn from_env() -> Option<Arc<Self>> {
		let enabled = env_parse("FREE_POOL_ENABLED", false);
		if !enabled {
			return None;
		}
		Some(Arc::new(Self {
			config: PoolConfig::from_env(),
			proxies: RwLock::new(Vec::new()),
			sticky: RwLock::new(HashMap::new()),
			cursor: AtomicUsize::new(0),
			refreshes: AtomicU64::new(0),
			failures: AtomicU64::new(0),
		}))
	}

	pub fn config(&self) -> &PoolConfig {
		&self.config
	}

	pub fn stats(&self) -> (u64, u64) {
		(
			self.refreshes.load(Ordering::Relaxed),
			self.failures.load(Ordering::Relaxed),
		)
	}

	/// Snapshot of the currently healthy nodes, fastest first.
	pub async fn healthy(&self) -> Vec<PoolProxy> {
		self.proxies.read().await.clone()
	}

	/// Round-robin pick of the next healthy node.
	pub async fn pick(&self) -> Option<PoolProxy> {
		let guard = self.proxies.read().await;
		if guard.is_empty() {
			return None;
		}
		let index = self.cursor.fetch_add(1, Ordering::Relaxed) % guard.len();
		Some(guard[index].clone())
	}

	/// Sticky pick: keep the same pooled node for a hostname (for example
	/// between GET /login and POST /login) until the TTL expires or the node
	/// fails. Without a sticky entry, the next round-robin node is pinned.
	pub async fn pick_for(&self, host: &str) -> Option<PoolProxy> {
		let key = normalize_host(host);
		let now = Instant::now();
		{
			let sticky = self.sticky.read().await;
			if let Some(entry) = sticky.get(&key) {
				if entry.expires_at > now {
					return Some(entry.proxy.clone());
				}
			}
		}

		let proxy = self.pick().await?;
		let mut sticky = self.sticky.write().await;
		let now = Instant::now();
		sticky.retain(|_, entry| entry.expires_at > now);
		if sticky.len() >= 4096 {
			sticky.clear();
		}
		sticky.insert(
			key,
			StickyEntry {
				proxy: proxy.clone(),
				expires_at: now + self.config.sticky_ttl,
			},
		);
		Some(proxy)
	}

	/// Drop a sticky pin after its node failed so the next pick can move to
	/// another healthy egress IP.
	pub async fn mark_failed(&self, host: &str, proxy: &PoolProxy) {
		self.failures.fetch_add(1, Ordering::Relaxed);
		let key = normalize_host(host);
		let mut sticky = self.sticky.write().await;
		let matches = sticky
			.get(&key)
			.map(|entry| entry.proxy.host == proxy.host && entry.proxy.port == proxy.port)
			.unwrap_or(false);
		if matches {
			sticky.remove(&key);
		}
	}

	/// Count a failed connection attempt through a pooled node.
	pub fn record_failure(&self) {
		self.failures.fetch_add(1, Ordering::Relaxed);
	}

	/// Background task: refresh now, then every `refresh` interval.
	pub async fn run(self: Arc<Self>) {
		info!(
			"free egress pool: enabled (list {}, keep {} nodes, refresh {}s)",
			self.config.list_url,
			self.config.max_pool,
			self.config.refresh.as_secs()
		);
		loop {
			match self.refresh().await {
				Ok(count) => info!("free egress pool: {count} healthy SOCKS5 nodes"),
				Err(err) => warn!("free egress pool refresh failed: {err:#}"),
			}
			tokio::time::sleep(self.config.refresh).await;
		}
	}

	/// Fetch the list, probe candidates in parallel, and replace the pool.
	pub async fn refresh(&self) -> Result<usize> {
		let body = fetch_text(&self.config.list_url)
			.await
			.with_context(|| format!("failed to fetch {}", self.config.list_url))?;
		let candidates = parse_list(&body, self.config.candidates);
		if candidates.is_empty() {
			bail!("free proxy list returned no SOCKS5 nodes");
		}
		debug!("free egress pool: probing {} candidates", candidates.len());

		let target = self.config.check_target.clone();
		let timeout = self.config.probe_timeout;
		let mut healthy: Vec<PoolProxy> = stream::iter(candidates.into_iter().map(|(host, port)| {
			let target = target.clone();
			async move { probe(host, port, timeout, &target).await }
		}))
		.buffer_unordered(self.config.concurrency)
		.filter_map(|result| async move { result.ok() })
		.collect()
		.await;

		healthy.sort_by_key(|node| node.latency_ms);
		healthy.truncate(self.config.max_pool);
		let count = healthy.len();
		let healthy_nodes: Vec<(String, u16)> = healthy
			.iter()
			.map(|node| (node.host.clone(), node.port))
			.collect();
		*self.proxies.write().await = healthy;
		self.sticky.write().await.retain(|_, entry| {
			healthy_nodes
				.iter()
				.any(|(host, port)| *host == entry.proxy.host && *port == entry.proxy.port)
		});
		self.refreshes.fetch_add(1, Ordering::Relaxed);
		Ok(count)
	}
}

/// Parse a text list (`socks5://host:port` per line) or a proxifly JSON array.
pub fn parse_list(body: &str, limit: usize) -> Vec<(String, u16)> {
	let mut entries: Vec<String> = Vec::new();
	let trimmed = body.trim_start();
	if trimmed.starts_with('[') {
		if let Ok(value) = serde_json::from_str::<serde_json::Value>(body) {
			if let Some(items) = value.as_array() {
				for item in items {
					let raw = item
						.get("proxy")
						.and_then(serde_json::Value::as_str)
						.or_else(|| item.as_str());
					if let Some(raw) = raw {
						entries.push(raw.to_string());
					}
				}
			}
		}
	} else {
		entries.extend(
			body.lines()
				.map(|line| line.trim().trim_matches('"'))
				.filter(|line| !line.is_empty())
				.map(ToString::to_string),
		);
	}

	let mut out: Vec<(String, u16)> = Vec::new();
	for entry in entries {
		let normalized = if entry.contains("://") {
			entry.clone()
		} else {
			format!("socks5://{entry}")
		};
		let Ok(url) = url::Url::parse(&normalized) else {
			continue;
		};
		if !matches!(url.scheme(), "socks5" | "socks5h") {
			continue;
		}
		if url.username() != "" || url.password().is_some() {
			// Public list entries are unauthenticated; skip credentialed ones.
		}
		let (Some(host), Some(port)) = (url.host_str(), url.port()) else {
			continue;
		};
		out.push((host.trim_matches(['[', ']']).to_string(), port));
		if out.len() >= limit {
			break;
		}
	}
	out
}

/// Probe one node: SOCKS5 no-auth handshake plus CONNECT to the check target.
async fn probe(host: String, port: u16, timeout: Duration, check_target: &str) -> Result<PoolProxy> {
	let started = Instant::now();
	let mut stream = tokio::time::timeout(timeout, TcpStream::connect((host.as_str(), port)))
		.await
		.map_err(|_| anyhow!("connect timed out"))?
		.with_context(|| format!("connect to {host}:{port} failed"))?;
	stream.set_nodelay(true).ok();

	let (target_host, target_port) = check_target
		.split_once(':')
		.context("FREE_POOL_CHECK_TARGET must be host:port")?;
	let target_port: u16 = target_port.parse().context("invalid check target port")?;
	if target_host.is_empty() || target_host.len() > 255 {
		bail!("invalid check target host");
	}

	tokio::time::timeout(timeout, async {
		// Greeting: no authentication only.
		stream.write_all(&[0x05, 0x01, 0x00]).await?;
		let mut choice = [0u8; 2];
		stream.read_exact(&mut choice).await?;
		if choice[0] != 0x05 || choice[1] != 0x00 {
			return Err(io::Error::new(
				io::ErrorKind::PermissionDenied,
				"proxy does not offer no-auth SOCKS5",
			));
		}

		// CONNECT with a remote hostname (remote DNS, same as HyperJet egress).
		let mut request = vec![0x05, 0x01, 0x00, 0x03, target_host.len() as u8];
		request.extend_from_slice(target_host.as_bytes());
		request.extend_from_slice(&target_port.to_be_bytes());
		stream.write_all(&request).await?;

		let mut head = [0u8; 4];
		stream.read_exact(&mut head).await?;
		if head[0] != 0x05 || head[1] != 0x00 {
			return Err(io::Error::new(
				io::ErrorKind::ConnectionRefused,
				format!("CONNECT rejected (reply 0x{:02x})", head[1]),
			));
		}
		let skip = match head[3] {
			0x01 => 4 + 2,
			0x04 => 16 + 2,
			0x03 => {
				let mut len = [0u8; 1];
				stream.read_exact(&mut len).await?;
				usize::from(len[0]) + 2
			}
			other => {
				return Err(io::Error::new(
					io::ErrorKind::InvalidData,
					format!("unknown address type 0x{other:02x}"),
				));
			}
		};
		let mut discard = vec![0u8; skip];
		stream.read_exact(&mut discard).await?;
		Ok::<(), io::Error>(())
	})
	.await
	.map_err(|_| anyhow!("probe timed out"))?
	.map_err(|err| anyhow!("probe failed: {err}"))?;

	Ok(PoolProxy {
		host,
		port,
		latency_ms: started.elapsed().as_millis() as u64,
	})
}

/// HTTPS (or plain HTTP) GET with system roots, HTTP/1.1, connection close.
async fn fetch_text(raw_url: &str) -> Result<String> {
	let url = url::Url::parse(raw_url).context("invalid FREE_POOL_URL")?;
	let host = url.host_str().context("URL has no host")?.to_string();
	let port = url.port_or_known_default().context("URL has no port")?;
	let path = if url.path().is_empty() { "/" } else { url.path() };
	let path = match url.query() {
		Some(query) => format!("{path}?{query}"),
		None => path.to_string(),
	};
	let tcp = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((host.as_str(), port)))
		.await
		.map_err(|_| anyhow!("connect to {host}:{port} timed out"))?
		.with_context(|| format!("connect to {host}:{port} failed"))?;

	let request = format!(
		"GET {path} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: hyperjet-epoxy/{}\r\nAccept: */*\r\nConnection: close\r\n\r\n",
		env!("CARGO_PKG_VERSION")
	);
	let host_header = if port == 443 || port == 80 {
		host.clone()
	} else {
		format!("{host}:{port}")
	};
	let request = request.replacen(&format!("Host: {host}\r\n"), &format!("Host: {host_header}\r\n"), 1);

	let raw = match url.scheme() {
		"https" => {
			let mut roots = RootCertStore::empty();
			let pem = std::fs::read(SYSTEM_ROOTS).context("failed to read system CA roots")?;
			let mut reader = std::io::BufReader::new(pem.as_slice());
			for cert in rustls_pemfile::certs(&mut reader) {
				roots
					.add(cert.context("invalid CA certificate")?)
					.context("failed to add CA certificate")?;
			}
			let config = ClientConfig::builder()
				.with_root_certificates(roots)
				.with_no_client_auth();
			let connector = TlsConnector::from(Arc::new(config));
			let server_name =
				ServerName::try_from(host.clone()).context("invalid TLS server name")?;
			let mut tls = connector
				.connect(server_name, tcp)
				.await
				.context("TLS handshake failed")?;
			tls.write_all(request.as_bytes()).await?;
			let mut buf = Vec::new();
			tls.read_to_end(&mut buf).await?;
			buf
		}
		"http" => {
			let mut tcp = tcp;
			tcp.write_all(request.as_bytes()).await?;
			let mut buf = Vec::new();
			tcp.read_to_end(&mut buf).await?;
			buf
		}
		other => bail!("FREE_POOL_URL must use https:// or http://, got {other}://"),
	};

	if raw.len() > MAX_LIST_BYTES {
		bail!("proxy list response is too large");
	}
	let split = raw
		.windows(4)
		.position(|window| window == b"\r\n\r\n")
		.context("malformed HTTP response")?;
	let head = String::from_utf8_lossy(&raw[..split]);
	let status = head
		.lines()
		.next()
		.and_then(|line| line.split_whitespace().nth(1))
		.and_then(|code| code.parse::<u16>().ok())
		.unwrap_or(0);
	if status != 200 {
		bail!("proxy list request returned HTTP {status}");
	}
	let body = &raw[split + 4..];
	let chunked = head
		.lines()
		.any(|line| line.to_ascii_lowercase().starts_with("transfer-encoding:") && line.to_ascii_lowercase().contains("chunked"));
	if chunked {
		let decoded = decode_chunked(body).context("invalid chunked response")?;
		return Ok(String::from_utf8_lossy(&decoded).into_owned());
	}
	Ok(String::from_utf8_lossy(body).into_owned())
}

fn decode_chunked(mut body: &[u8]) -> Result<Vec<u8>> {
	let mut out = Vec::new();
	loop {
		let line_end = body
			.windows(2)
			.position(|window| window == b"\r\n")
			.context("missing chunk size line")?;
		let line = std::str::from_utf8(&body[..line_end])?;
		let size = usize::from_str_radix(line.split(';').next().unwrap_or("").trim(), 16)
			.context("invalid chunk size")?;
		body = &body[line_end + 2..];
		if size == 0 {
			break;
		}
		if body.len() < size + 2 {
			bail!("truncated chunk");
		}
		out.extend_from_slice(&body[..size]);
		body = &body[size + 2..];
	}
	Ok(out)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_text_and_json_lists_and_skips_bad_lines() {
		let text = "socks5://1.2.3.4:1080\nsocks5h://5.6.7.8:9050\nnot a proxy\nhttp://9.9.9.9:80\n1.1.1.1:4145\n";
		let list = parse_list(text, 10);
		assert_eq!(
			list,
			vec![
				("1.2.3.4".to_string(), 1080),
				("5.6.7.8".to_string(), 9050),
				("1.1.1.1".to_string(), 4145)
			]
		);

		let json = r#"[{"proxy":"socks5://2.2.2.2:1080"},{"proxy":"socks5://3.3.3.3:4145"}]"#;
		let list = parse_list(json, 1);
		assert_eq!(list, vec![("2.2.2.2".to_string(), 1080)]);
	}

	#[tokio::test]
	#[ignore = "network access"]
	async fn fetches_the_live_proxifly_list() {
		let body = fetch_text(DEFAULT_LIST_URL).await.unwrap();
		let list = parse_list(&body, 5000);
		assert!(list.len() > 10, "expected a populated SOCKS5 list, got {}", list.len());
	}

	#[test]
	fn decodes_chunked_bodies() {
		let body = b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
		assert_eq!(decode_chunked(body).unwrap(), b"hello world");
	}

	#[tokio::test]
	async fn probe_accepts_a_working_socks5_node() {
		use tokio::net::TcpListener;

		let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
		let addr = listener.local_addr().unwrap();
		let task = tokio::spawn(async move {
			let (mut sock, _) = listener.accept().await.unwrap();
			let mut greeting = [0u8; 3];
			sock.read_exact(&mut greeting).await.unwrap();
			sock.write_all(&[0x05, 0x00]).await.unwrap();
			let mut req = [0u8; 4];
			sock.read_exact(&mut req).await.unwrap();
			let mut len = [0u8; 1];
			sock.read_exact(&mut len).await.unwrap();
			let mut rest = vec![0u8; usize::from(len[0]) + 2];
			sock.read_exact(&mut rest).await.unwrap();
			sock.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80])
				.await
				.unwrap();
			let mut eof = [0u8; 1];
			let _ = sock.read(&mut eof).await;
		});

		let node = probe("127.0.0.1".to_string(), addr.port(), Duration::from_secs(2), "example.com:80")
			.await
			.unwrap();
		assert_eq!(node.port, addr.port());
		let _ = task.await;
	}

	#[tokio::test]
	async fn probe_rejects_a_dead_node() {
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
		let port = listener.local_addr().unwrap().port();
		drop(listener);
		let result = probe("127.0.0.1".to_string(), port, Duration::from_millis(300), "example.com:80").await;
		assert!(result.is_err());
	}

	fn test_pool() -> EgressPool {
		EgressPool {
			config: PoolConfig {
				list_url: String::new(),
				refresh: Duration::from_secs(60),
				max_pool: 2,
				candidates: 1,
				probe_timeout: Duration::from_secs(1),
				concurrency: 1,
				check_target: "example.com:80".to_string(),
				sticky_ttl: Duration::from_secs(600),
			},
			proxies: RwLock::new(vec![
				PoolProxy {
					host: "1.1.1.1".to_string(),
					port: 1080,
					latency_ms: 10,
				},
				PoolProxy {
					host: "2.2.2.2".to_string(),
					port: 1080,
					latency_ms: 20,
				},
			]),
			sticky: RwLock::new(HashMap::new()),
			cursor: AtomicUsize::new(0),
			refreshes: AtomicU64::new(0),
			failures: AtomicU64::new(0),
		}
	}

	#[tokio::test]
	async fn sticky_pick_holds_a_domain_on_one_node() {
		let pool = test_pool();
		let first = pool.pick_for("accounts.google.com").await.unwrap();
		for _ in 0..5 {
			let next = pool.pick_for("accounts.google.com").await.unwrap();
			assert_eq!((first.host.as_str(), first.port), (next.host.as_str(), next.port));
		}
		let other = pool.pick_for("example.org").await.unwrap();
		assert_eq!(other.port, 1080);
	}

	#[tokio::test]
	async fn failed_sticky_node_is_replaced_for_the_same_domain() {
		let pool = test_pool();
		let first = pool.pick_for("discord.com").await.unwrap();
		pool.mark_failed("discord.com", &first).await;
		let second = pool.pick_for("discord.com").await.unwrap();
		assert_ne!(
			(first.host.as_str(), first.port),
			(second.host.as_str(), second.port)
		);
		assert_eq!(pool.stats().1, 1);
	}
}
