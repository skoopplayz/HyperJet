use std::process::Command;

// Upstream epoxy-server embeds git metadata through vergen. HyperJet builds
// inside Docker without a .git directory, so use explicit, optional overrides.
fn main() {
	let git_sha = std::env::var("HYPERJET_GIT_SHA").unwrap_or_else(|_| "hyperjet".to_string());
	let rustc = Command::new(std::env::var("RUSTC").unwrap_or_else(|_| "rustc".to_string()))
		.arg("--version")
		.output()
		.ok()
		.and_then(|out| String::from_utf8(out.stdout).ok())
		.and_then(|text| text.split_whitespace().nth(1).map(ToString::to_string))
		.unwrap_or_else(|| "unknown".to_string());
	let host = std::env::var("TARGET").unwrap_or_else(|_| "unknown".to_string());

	println!("cargo:rerun-if-env-changed=HYPERJET_GIT_SHA");
	println!("cargo:rustc-env=VERGEN_GIT_SHA={git_sha}");
	println!("cargo:rustc-env=VERGEN_GIT_DIRTY=false");
	println!("cargo:rustc-env=VERGEN_RUSTC_SEMVER={rustc}");
	println!("cargo:rustc-env=VERGEN_RUSTC_HOST_TRIPLE={host}");
}
