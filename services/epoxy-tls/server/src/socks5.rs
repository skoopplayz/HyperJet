//! SOCKS5 egress for HyperJet.
//!
//! TCP streams use [`tokio_socks::tcp::Socks5Stream`]. The `tokio-socks` crate
//! (0.5.x) does not implement UDP ASSOCIATE, so UDP streams use a small RFC 1928
//! implementation below. Both paths send the destination hostname to the proxy
//! (remote DNS), so target lookups do not leak from the VPS.
//!
//! Configuration comes from environment variables:
//! - `SOCKS5_URL`  `socks5://host:port` (also accepts `socks5h://` and `host:port`)
//! - `SOCKS5_USER` optional username; overrides credentials embedded in the URL
//! - `SOCKS5_PASS` optional password; overrides credentials embedded in the URL

use std::{
	env, io,
	net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
	sync::Arc,
	time::Duration,
};

use anyhow::{anyhow, bail, Context, Result};
use lazy_static::lazy_static;
use log::{info, warn};
use tokio::{
	io::{AsyncReadExt, AsyncWriteExt},
	net::{lookup_host, TcpStream, UdpSocket},
};
use tokio_socks::tcp::Socks5Stream;

use crate::egress_pool;

const SOCKS_VERSION: u8 = 0x05;
const AUTH_VERSION: u8 = 0x01;
const CMD_UDP_ASSOCIATE: u8 = 0x03;
const ATYP_IPV4: u8 = 0x01;
const ATYP_DOMAIN: u8 = 0x03;
const ATYP_IPV6: u8 = 0x04;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

lazy_static! {
	/// Parsed once at startup. `None` means direct egress (development default).
	pub static ref SOCKS5: Option<Arc<Socks5Config>> = match Socks5Config::from_env() {
		Ok(config) => config.map(Arc::new),
		Err(err) => panic!("invalid SOCKS5 configuration: {err:#}"),
	};
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Auth {
	username: String,
	password: String,
}

#[derive(Debug, Clone)]
pub struct Socks5Config {
	proxy_host: String,
	proxy_port: u16,
	auth: Option<Auth>,
}

impl Socks5Config {
	/// Read configuration from the process environment.
	pub fn from_env() -> Result<Option<Self>> {
		let raw = match env::var("SOCKS5_URL") {
			Ok(value) if !value.trim().is_empty() => value,
			_ => return Ok(None),
		};
		let user = env::var("SOCKS5_USER")
			.ok()
			.filter(|value| !value.is_empty());
		let pass = env::var("SOCKS5_PASS").ok();

		Self::parse(&raw, user.as_deref(), pass.as_deref()).map(Some)
	}

	/// Parse a SOCKS5 URL and apply the optional environment credential overrides.
	pub fn parse(
		raw: &str,
		user_override: Option<&str>,
		pass_override: Option<&str>,
	) -> Result<Self> {
		let trimmed = raw.trim();
		let normalized = if trimmed.contains("://") {
			trimmed.to_string()
		} else {
			format!("socks5://{trimmed}")
		};
		let url = url::Url::parse(&normalized).context("SOCKS5_URL is not a valid URL")?;
		match url.scheme() {
			"socks5" | "socks5h" => {}
			other => bail!("SOCKS5_URL must use socks5:// or socks5h://, got {other}://"),
		}

		let proxy_host = url
			.host_str()
			.context("SOCKS5_URL must include a proxy hostname")?
			.trim_matches(['[', ']'])
			.to_string();
		if proxy_host.is_empty() {
			bail!("SOCKS5_URL must include a proxy hostname");
		}
		let proxy_port = url
			.port()
			.context("SOCKS5_URL must include an explicit proxy port")?;

		let url_user = percent_decode(url.username());
		let url_pass = url.password().map(percent_decode);
		let mut username = url_user;
		let mut password = url_pass.unwrap_or_default();
		if let Some(user) = user_override {
			username = user.to_string();
			// A username override without SOCKS5_PASS means "no password".
			password = pass_override.unwrap_or_default().to_string();
		} else if let Some(pass) = pass_override {
			password = pass.to_string();
		}

		let auth = if username.is_empty() && password.is_empty() {
			None
		} else {
			if username.len() > 255 || password.len() > 255 {
				bail!("SOCKS5 username and password must each be at most 255 bytes");
			}
			Some(Auth { username, password })
		};

		Ok(Self {
			proxy_host,
			proxy_port,
			auth,
		})
	}

	/// Safe description for logs. Never includes credentials.
	pub fn describe(&self) -> String {
		let auth = if self.auth.is_some() {
			" (username/password auth)"
		} else {
			""
		};
		format!("{}:{}{}", self.proxy_host, self.proxy_port, auth)
	}

	async fn proxy_addrs(&self) -> Result<Vec<SocketAddr>> {
		let addrs: Vec<SocketAddr> = lookup_host((self.proxy_host.as_str(), self.proxy_port))
			.await
			.with_context(|| format!("failed to resolve SOCKS5 proxy {}", self.describe()))?
			.collect();
		if addrs.is_empty() {
			bail!("SOCKS5 proxy {} did not resolve", self.describe());
		}
		Ok(addrs)
	}

	/// Open a TCP stream to `host:port` through the proxy.
	pub async fn connect_tcp(&self, host: &str, port: u16) -> Result<Socks5Stream<TcpStream>> {
		let addrs = self.proxy_addrs().await?;
		let target = (host, port);
		let stream = tokio::time::timeout(CONNECT_TIMEOUT, async {
			match &self.auth {
				Some(auth) => {
					Socks5Stream::connect_with_password(
						addrs.as_slice(),
						target,
						&auth.username,
						&auth.password,
					)
					.await
				}
				None => Socks5Stream::connect(addrs.as_slice(), target).await,
			}
		})
		.await
		.map_err(|_| anyhow!("SOCKS5 connect to {host}:{port} timed out"))?
		.map_err(|err| anyhow!("SOCKS5 connect to {host}:{port} failed: {err}"))?;

		stream
			.set_nodelay(true)
			.context("failed to set TCP_NODELAY on SOCKS5 stream")?;
		Ok(stream)
	}

	/// Open a UDP ASSOCIATE session and connect its relay socket to the relay.
	pub async fn connect_udp(&self, host: &str, port: u16) -> Result<Socks5UdpStream> {
		let addrs = self.proxy_addrs().await?;
		let proxy_addr = addrs[0];
		let target = SocksAddr::from_host(host, port)?;
		let mut control = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(proxy_addr))
			.await
			.map_err(|_| anyhow!("SOCKS5 proxy TCP connect timed out"))?
			.context("failed to connect to SOCKS5 proxy for UDP ASSOCIATE")?;
		control.set_nodelay(true)?;

		// Greeting: offer no-auth, and username/password when configured.
		let mut methods = vec![0x00u8];
		if self.auth.is_some() {
			methods.push(0x02);
		}
		let mut greeting = vec![SOCKS_VERSION, methods.len() as u8];
		greeting.extend_from_slice(&methods);
		control.write_all(&greeting).await?;

		let mut selection = [0u8; 2];
		control.read_exact(&mut selection).await?;
		if selection[0] != SOCKS_VERSION {
			bail!("SOCKS5 proxy returned an invalid version");
		}
		match selection[1] {
			0x00 => {}
			0x02 => {
				let auth = self.auth.as_ref().context(
					"SOCKS5 proxy requested username/password auth but none is configured",
				)?;
				let mut request = Vec::with_capacity(3 + auth.username.len() + auth.password.len());
				request.push(AUTH_VERSION);
				request.push(auth.username.len() as u8);
				request.extend_from_slice(auth.username.as_bytes());
				request.push(auth.password.len() as u8);
				request.extend_from_slice(auth.password.as_bytes());
				control.write_all(&request).await?;

				let mut reply = [0u8; 2];
				control.read_exact(&mut reply).await?;
				if reply[0] != AUTH_VERSION || reply[1] != 0x00 {
					bail!("SOCKS5 username/password authentication failed");
				}
			}
			0xff => bail!("SOCKS5 proxy rejected all offered authentication methods"),
			method => bail!("SOCKS5 proxy selected unsupported auth method 0x{method:02x}"),
		}

		// UDP ASSOCIATE. DST.ADDR/DST.PORT are the address the client will send
		// from; all-zero means "unknown", which is valid for a NATed client.
		control
			.write_all(&[
				SOCKS_VERSION,
				CMD_UDP_ASSOCIATE,
				0x00,
				ATYP_IPV4,
				0,
				0,
				0,
				0,
				0,
				0,
			])
			.await?;

		let mut reply = [0u8; 4];
		control.read_exact(&mut reply).await?;
		if reply[0] != SOCKS_VERSION {
			bail!("SOCKS5 UDP ASSOCIATE reply had an invalid version");
		}
		if reply[1] != 0x00 {
			bail!(
				"SOCKS5 UDP ASSOCIATE was rejected (reply code 0x{:02x})",
				reply[1]
			);
		}
		let mut relay = read_reply_addr(&mut control, reply[3]).await?;
		if relay.ip().is_unspecified() {
			relay.set_ip(proxy_addr.ip());
		}

		let bind_addr = if relay.is_ipv4() {
			SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0)
		} else {
			SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0)
		};
		let socket = UdpSocket::bind(bind_addr)
			.await
			.context("failed to bind local UDP socket for SOCKS5 relay")?;
		socket
			.connect(relay)
			.await
			.with_context(|| format!("failed to connect UDP socket to SOCKS5 relay {relay}"))?;

		Ok(Socks5UdpStream {
			socket,
			_control: control,
			target,
		})
	}

	/// Wrap a host:port into a no-auth config. Used for pooled public nodes.
	pub fn from_host_port(host: &str, port: u16) -> Result<Self> {
		Self::parse(&format!("socks5://{host}:{port}"), None, None)
	}
}

/// Connect TCP through the primary SOCKS5 proxy, or through the free egress
/// pool when no primary is configured or the primary fails.
pub async fn connect_tcp_with_failover(host: &str, port: u16) -> Result<Socks5Stream<TcpStream>> {
	let mut last_error: Option<anyhow::Error> = None;
	if let Some(proxy) = SOCKS5.as_ref() {
		match proxy.connect_tcp(host, port).await {
			Ok(stream) => return Ok(stream),
			Err(err) => {
				if let Some(pool) = egress_pool::POOL.as_ref() {
					warn!(
						"primary SOCKS5 egress failed for {host}:{port}, trying the free pool: {err:#}"
					);
					pool.record_failure();
					last_error = Some(err);
				} else {
					return Err(err);
				}
			}
		}
	}
	if let Some(pool) = egress_pool::POOL.as_ref() {
		let attempts = pool.healthy().await.len().clamp(1, 3);
		for _ in 0..attempts {
			// Sticky per hostname so GET /login and POST /login leave through
			// the same residential IP unless that node fails.
			let Some(node) = pool.pick_for(host).await else {
				break;
			};
			let config = Socks5Config::from_host_port(&node.host, node.port)?;
			match config.connect_tcp(host, port).await {
				Ok(stream) => return Ok(stream),
				Err(err) => {
					pool.mark_failed(host, &node).await;
					warn!("free pool node {} failed for {host}:{port}: {err:#}", node.describe());
					last_error = Some(err);
				}
			}
		}
	}
	Err(last_error.unwrap_or_else(|| anyhow!("no SOCKS5 egress is available")))
}

/// Open a UDP ASSOCIATE session through the primary proxy, or the free pool.
pub async fn connect_udp_with_failover(host: &str, port: u16) -> Result<Socks5UdpStream> {
	let mut last_error: Option<anyhow::Error> = None;
	if let Some(proxy) = SOCKS5.as_ref() {
		match proxy.connect_udp(host, port).await {
			Ok(stream) => return Ok(stream),
			Err(err) => {
				if let Some(pool) = egress_pool::POOL.as_ref() {
					warn!(
						"primary SOCKS5 UDP egress failed for {host}:{port}, trying the free pool: {err:#}"
					);
					pool.record_failure();
					last_error = Some(err);
				} else {
					return Err(err);
				}
			}
		}
	}
	if let Some(pool) = egress_pool::POOL.as_ref() {
		let attempts = pool.healthy().await.len().clamp(1, 3);
		for _ in 0..attempts {
			let Some(node) = pool.pick_for(host).await else {
				break;
			};
			let config = Socks5Config::from_host_port(&node.host, node.port)?;
			match config.connect_udp(host, port).await {
				Ok(stream) => return Ok(stream),
				Err(err) => {
					pool.mark_failed(host, &node).await;
					warn!("free pool node {} failed UDP for {host}:{port}: {err:#}", node.describe());
					last_error = Some(err);
				}
			}
		}
	}
	Err(last_error.unwrap_or_else(|| anyhow!("no SOCKS5 UDP egress is available")))
}

async fn read_reply_addr(control: &mut TcpStream, atyp: u8) -> Result<SocketAddr> {
	async fn read_port(control: &mut TcpStream) -> io::Result<u16> {
		let mut port = [0u8; 2];
		control.read_exact(&mut port).await?;
		Ok(u16::from_be_bytes(port))
	}

	match atyp {
		ATYP_IPV4 => {
			let mut octets = [0u8; 4];
			control.read_exact(&mut octets).await?;
			let port = read_port(control).await?;
			Ok(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(octets)), port))
		}
		ATYP_IPV6 => {
			let mut octets = [0u8; 16];
			control.read_exact(&mut octets).await?;
			let port = read_port(control).await?;
			Ok(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port))
		}
		ATYP_DOMAIN => {
			let mut len = [0u8; 1];
			control.read_exact(&mut len).await?;
			let mut domain = vec![0u8; len[0] as usize];
			control.read_exact(&mut domain).await?;
			let port = read_port(control).await?;
			let host = String::from_utf8(domain).context("SOCKS5 relay hostname is not UTF-8")?;
			let ip: IpAddr = host
				.parse()
				.context("SOCKS5 relay replied with a non-IP hostname; connect to the proxy address manually")?;
			Ok(SocketAddr::new(ip, port))
		}
		other => bail!("SOCKS5 UDP ASSOCIATE reply used unknown address type 0x{other:02x}"),
	}
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SocksAddr {
	Ip(SocketAddr),
	Domain(String, u16),
}

impl SocksAddr {
	fn from_host(host: &str, port: u16) -> Result<Self> {
		if let Ok(ip) = host.parse::<IpAddr>() {
			return Ok(Self::Ip(SocketAddr::new(ip, port)));
		}
		if host.is_empty() || host.len() > 255 {
			bail!("invalid UDP target hostname length");
		}
		Ok(Self::Domain(host.to_string(), port))
	}

	fn encode(&self, out: &mut Vec<u8>) {
		let port = match self {
			Self::Ip(addr) => {
				match addr.ip() {
					IpAddr::V4(ip) => {
						out.push(ATYP_IPV4);
						out.extend_from_slice(&ip.octets());
					}
					IpAddr::V6(ip) => {
						out.push(ATYP_IPV6);
						out.extend_from_slice(&ip.octets());
					}
				}
				addr.port()
			}
			Self::Domain(host, port) => {
				out.push(ATYP_DOMAIN);
				out.push(host.len() as u8);
				out.extend_from_slice(host.as_bytes());
				*port
			}
		};
		out.extend_from_slice(&port.to_be_bytes());
	}
}

/// A connected UDP stream relayed through SOCKS5 UDP ASSOCIATE.
///
/// The TCP control connection must stay open for the lifetime of the UDP
/// association, so it is stored in this struct.
pub struct Socks5UdpStream {
	socket: UdpSocket,
	_control: TcpStream,
	target: SocksAddr,
}

impl Socks5UdpStream {
	/// Send one datagram to the target through the relay.
	pub async fn send(&self, data: &[u8]) -> io::Result<()> {
		let mut packet = Vec::with_capacity(4 + 1 + 1 + 16 + 2 + data.len());
		packet.extend_from_slice(&[0x00, 0x00, 0x00]); // RSV, FRAG=0
		self.target.encode(&mut packet);
		packet.extend_from_slice(data);
		self.socket.send(&packet).await.map(|_| ())
	}

	/// Receive one datagram from the relay and copy its payload into `buf`.
	pub async fn recv(&self, buf: &mut [u8]) -> io::Result<usize> {
		// A SOCKS5 UDP header is at most 22 bytes: RSV(2) + FRAG(1) + ATYP(1)
		// + domain length(1) + domain(255) is not possible (max 262); 65535 is
		// larger than any UDP payload, so use a full-size scratch buffer.
		let mut packet = vec![0u8; 65535 + 512];
		let size = self.socket.recv(&mut packet).await?;
		let offset = udp_payload_offset(&packet[..size])?;
		let payload = &packet[offset..size];
		if payload.len() > buf.len() {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				"UDP datagram larger than receive buffer",
			));
		}
		buf[..payload.len()].copy_from_slice(payload);
		Ok(payload.len())
	}
}

/// Validate a SOCKS5 UDP datagram header and return the payload offset.
fn udp_payload_offset(packet: &[u8]) -> io::Result<usize> {
	if packet.len() < 4 {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"short SOCKS5 UDP datagram",
		));
	}
	if packet[2] != 0 {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"fragmented SOCKS5 UDP datagrams are not supported",
		));
	}
	let addr_len = match packet[3] {
		ATYP_IPV4 => 4,
		ATYP_IPV6 => 16,
		ATYP_DOMAIN => {
			1 + usize::from(*packet.get(4).ok_or_else(|| {
				io::Error::new(io::ErrorKind::InvalidData, "short SOCKS5 UDP domain header")
			})?)
		}
		_ => {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				"unknown SOCKS5 UDP address type",
			));
		}
	};
	// header = RSV(2) + FRAG(1) + ATYP(1) + address + port(2)
	let offset = 4 + addr_len + 2;
	if packet.len() < offset {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"truncated SOCKS5 UDP datagram",
		));
	}
	Ok(offset)
}

/// A small percent-decoder for URL userinfo. Invalid escapes are kept verbatim.
fn percent_decode(input: &str) -> String {
	fn hex(byte: u8) -> Option<u8> {
		match byte {
			b'0'..=b'9' => Some(byte - b'0'),
			b'a'..=b'f' => Some(byte - b'a' + 10),
			b'A'..=b'F' => Some(byte - b'A' + 10),
			_ => None,
		}
	}

	let bytes = input.as_bytes();
	let mut out = Vec::with_capacity(bytes.len());
	let mut index = 0;
	while index < bytes.len() {
		if bytes[index] == b'%' && index + 2 < bytes.len() {
			if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
				out.push((high << 4) | low);
				index += 3;
				continue;
			}
		}
		out.push(bytes[index]);
		index += 1;
	}
	String::from_utf8_lossy(&out).into_owned()
}

/// Log the egress mode at startup without exposing credentials.
pub fn log_startup_mode() {
	if let Some(config) = SOCKS5.as_ref() {
		info!(
			"egress mode: SOCKS5 proxy {} (remote DNS)",
			config.describe()
		);
	} else if let Some(pool) = egress_pool::POOL.as_ref() {
		info!(
			"egress mode: free SOCKS5 pool only ({} warm nodes, refresh {}s)",
			pool.config().max_pool,
			pool.config().refresh.as_secs()
		);
	} else {
		info!("egress mode: direct VPS sockets (set SOCKS5_URL or FREE_POOL_ENABLED=true to use a SOCKS5 proxy)");
	}
	if SOCKS5.is_some() && egress_pool::pool_enabled() {
		info!("egress fallback: free SOCKS5 pool rotates in when the primary proxy fails");
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_plain_and_socks_urls() {
		let config = Socks5Config::parse("socks5://user:pass@127.0.0.1:1080", None, None).unwrap();
		assert_eq!(config.proxy_host, "127.0.0.1");
		assert_eq!(config.proxy_port, 1080);
		assert_eq!(
			config.auth,
			Some(Auth {
				username: "user".into(),
				password: "pass".into()
			})
		);

		let config = Socks5Config::parse("proxy.example:1081", None, None).unwrap();
		assert_eq!(config.proxy_host, "proxy.example");
		assert_eq!(config.proxy_port, 1081);
		assert_eq!(config.auth, None);
	}

	#[test]
	fn env_credentials_override_url_credentials() {
		let config = Socks5Config::parse(
			"socks5h://old:oldpass@proxy.example:1080",
			Some("new user"),
			Some("p@ss"),
		)
		.unwrap();
		assert_eq!(
			config.auth,
			Some(Auth {
				username: "new user".into(),
				password: "p@ss".into()
			})
		);
	}

	#[test]
	fn percent_decodes_userinfo() {
		let config = Socks5Config::parse(
			"socks5://us%65r:p%40ss%3Aword@proxy.example:1080",
			None,
			None,
		)
		.unwrap();
		assert_eq!(
			config.auth,
			Some(Auth {
				username: "user".into(),
				password: "p@ss:word".into()
			})
		);
	}

	#[test]
	fn rejects_missing_port_and_bad_scheme() {
		assert!(Socks5Config::parse("socks5://proxy.example", None, None).is_err());
		assert!(Socks5Config::parse("http://proxy.example:8080", None, None).is_err());
		assert!(
			Socks5Config::parse("socks5://proxy.example:1080", Some(&"u".repeat(256)), None)
				.is_err()
		);
	}

	#[test]
	fn describe_does_not_leak_password() {
		let config =
			Socks5Config::parse("socks5://user:supersecret@proxy.example:1080", None, None)
				.unwrap();
		let description = config.describe();
		assert!(description.contains("proxy.example:1080"));
		assert!(description.contains("username/password auth"));
		assert!(!description.contains("supersecret"));
		assert!(!description.contains("user:supersecret"));
	}

	#[test]
	fn encodes_udp_headers_for_ipv4_ipv6_and_domains() {
		let mut out = Vec::new();
		SocksAddr::Ip("1.2.3.4:53".parse().unwrap()).encode(&mut out);
		assert_eq!(out, vec![ATYP_IPV4, 1, 2, 3, 4, 0, 53]);

		let mut out = Vec::new();
		SocksAddr::Domain("example.com".into(), 443).encode(&mut out);
		assert_eq!(&out[..5], &[ATYP_DOMAIN, 11, b'e', b'x', b'a']);
		assert_eq!(&out[out.len() - 2..], &443u16.to_be_bytes());
	}

	#[test]
	fn parses_udp_payload_offset_and_rejects_bad_packets() {
		let mut packet = vec![0, 0, 0, ATYP_IPV4, 93, 184, 216, 34, 0, 80];
		packet.extend_from_slice(b"hello");
		assert_eq!(udp_payload_offset(&packet).unwrap(), 10);
		assert_eq!(&packet[udp_payload_offset(&packet).unwrap()..], b"hello");

		let mut fragmented = packet.clone();
		fragmented[2] = 1;
		assert!(udp_payload_offset(&fragmented).is_err());
		assert!(udp_payload_offset(&[0, 0, 0, ATYP_DOMAIN, 9, b'a']).is_err());
	}

	#[test]
	fn domain_target_encodes_as_domain_atyp() {
		let mut out = Vec::new();
		SocksAddr::Domain("example.com".into(), 443).encode(&mut out);
		let mut packet = vec![0, 0, 0];
		packet.extend_from_slice(&out);
		packet.extend_from_slice(b"x");
		assert_eq!(udp_payload_offset(&packet).unwrap(), packet.len() - 1);
	}

	/// Minimal SOCKS5 server that requires username/password auth, expects a
	/// domain CONNECT to target.example:443, then echoes tunnel bytes.
	async fn spawn_fake_tcp_proxy() -> (SocketAddr, tokio::task::JoinHandle<()>) {
		use tokio::net::TcpListener;

		let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
		let addr = listener.local_addr().unwrap();
		let task = tokio::spawn(async move {
			let (mut sock, _) = listener.accept().await.unwrap();
			let mut greeting = [0u8; 2];
			sock.read_exact(&mut greeting).await.unwrap();
			assert_eq!(greeting[0], SOCKS_VERSION);
			let mut methods = vec![0u8; greeting[1] as usize];
			sock.read_exact(&mut methods).await.unwrap();
			assert!(methods.contains(&0x02));
			sock.write_all(&[SOCKS_VERSION, 0x02]).await.unwrap();

			let mut auth_head = [0u8; 2];
			sock.read_exact(&mut auth_head).await.unwrap();
			assert_eq!(auth_head[0], AUTH_VERSION);
			let mut user = vec![0u8; auth_head[1] as usize];
			sock.read_exact(&mut user).await.unwrap();
			let mut pass_len = [0u8; 1];
			sock.read_exact(&mut pass_len).await.unwrap();
			let mut pass = vec![0u8; pass_len[0] as usize];
			sock.read_exact(&mut pass).await.unwrap();
			assert_eq!(user, b"alice");
			assert_eq!(pass, b"p@ss");
			sock.write_all(&[AUTH_VERSION, 0x00]).await.unwrap();

			let mut req = [0u8; 4];
			sock.read_exact(&mut req).await.unwrap();
			assert_eq!(req, [SOCKS_VERSION, 0x01, 0x00, ATYP_DOMAIN]);
			let mut host_len = [0u8; 1];
			sock.read_exact(&mut host_len).await.unwrap();
			let mut host = vec![0u8; host_len[0] as usize];
			sock.read_exact(&mut host).await.unwrap();
			let mut port = [0u8; 2];
			sock.read_exact(&mut port).await.unwrap();
			assert_eq!(host, b"target.example");
			assert_eq!(u16::from_be_bytes(port), 443);
			sock.write_all(&[
				SOCKS_VERSION,
				0x00,
				0x00,
				ATYP_IPV4,
				127,
				0,
				0,
				1,
				0x1f,
				0x90,
			])
			.await
			.unwrap();

			let mut buf = [0u8; 64];
			loop {
				let n = sock.read(&mut buf).await.unwrap();
				if n == 0 {
					break;
				}
				sock.write_all(&buf[..n]).await.unwrap();
			}
		});
		(addr, task)
	}

	#[tokio::test]
	async fn tcp_connect_authenticates_and_tunnels_domain_target() {
		let (addr, task) = spawn_fake_tcp_proxy().await;
		let config = Socks5Config::parse(
			&format!("socks5://{}:{}", addr.ip(), addr.port()),
			Some("alice"),
			Some("p@ss"),
		)
		.unwrap();

		let mut stream = config.connect_tcp("target.example", 443).await.unwrap();
		stream.write_all(b"hello").await.unwrap();
		let mut echoed = [0u8; 5];
		stream.read_exact(&mut echoed).await.unwrap();
		assert_eq!(&echoed, b"hello");
		drop(stream);
		tokio::time::timeout(Duration::from_secs(2), task)
			.await
			.expect("fake proxy did not finish")
			.unwrap();
	}

	/// Minimal SOCKS5 server for UDP ASSOCIATE: accepts the control connection,
	/// returns a UDP relay port, validates the encapsulated client datagram,
	/// and sends back an IPv4-headered echo.
	async fn spawn_fake_udp_proxy() -> (SocketAddr, tokio::task::JoinHandle<()>) {
		use tokio::net::{TcpListener, UdpSocket};

		let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
		let proxy_addr = listener.local_addr().unwrap();
		let relay = UdpSocket::bind("127.0.0.1:0").await.unwrap();
		let relay_addr = relay.local_addr().unwrap();
		let task = tokio::spawn(async move {
			let (mut control, _) = listener.accept().await.unwrap();
			let mut greeting = [0u8; 2];
			control.read_exact(&mut greeting).await.unwrap();
			assert!(greeting[1] >= 1);
			let mut methods = vec![0u8; greeting[1] as usize];
			control.read_exact(&mut methods).await.unwrap();
			assert!(methods.contains(&0x00));
			control.write_all(&[SOCKS_VERSION, 0x00]).await.unwrap();

			let mut req = [0u8; 10];
			control.read_exact(&mut req).await.unwrap();
			assert_eq!(
				req,
				[
					SOCKS_VERSION,
					CMD_UDP_ASSOCIATE,
					0,
					ATYP_IPV4,
					0,
					0,
					0,
					0,
					0,
					0
				]
			);
			let IpAddr::V4(relay_ip) = relay_addr.ip() else {
				panic!("test relay must be IPv4");
			};
			let mut reply = vec![SOCKS_VERSION, 0x00, 0x00, ATYP_IPV4];
			reply.extend_from_slice(&relay_ip.octets());
			reply.extend_from_slice(&relay_addr.port().to_be_bytes());
			control.write_all(&reply).await.unwrap();

			let mut buf = vec![0u8; 2048];
			let (n, peer) = relay.recv_from(&mut buf).await.unwrap();
			let packet = &buf[..n];
			assert_eq!(packet[0], 0);
			assert_eq!(packet[2], 0);
			assert_eq!(packet[3], ATYP_DOMAIN);
			let host_len = packet[4] as usize;
			assert_eq!(&packet[5..5 + host_len], b"dns.example");
			let port_offset = 5 + host_len;
			assert_eq!(
				u16::from_be_bytes([packet[port_offset], packet[port_offset + 1]]),
				53
			);
			let payload = &packet[port_offset + 2..];
			assert_eq!(payload, b"query");

			let mut response = vec![0, 0, 0, ATYP_IPV4, 127, 0, 0, 1, 0, 53];
			response.extend_from_slice(b"reply:");
			response.extend_from_slice(payload);
			relay.send_to(&response, peer).await.unwrap();

			// Association stays alive while the TCP control connection is open.
			let mut eof = [0u8; 1];
			let _ = control.read(&mut eof).await;
		});
		(proxy_addr, task)
	}

	#[tokio::test]
	async fn udp_associate_relays_domain_datagram_end_to_end() {
		let (proxy_addr, task) = spawn_fake_udp_proxy().await;
		let config = Socks5Config::parse(
			&format!("socks5://{}:{}", proxy_addr.ip(), proxy_addr.port()),
			None,
			None,
		)
		.unwrap();

		let stream = config.connect_udp("dns.example", 53).await.unwrap();
		stream.send(b"query").await.unwrap();
		let mut out = [0u8; 64];
		let n = tokio::time::timeout(Duration::from_secs(5), stream.recv(&mut out))
			.await
			.expect("timed out waiting for UDP relay reply")
			.unwrap();
		assert_eq!(&out[..n], b"reply:query");
		drop(stream);
		tokio::time::timeout(Duration::from_secs(2), task)
			.await
			.expect("fake UDP proxy did not finish")
			.unwrap();
	}
}
