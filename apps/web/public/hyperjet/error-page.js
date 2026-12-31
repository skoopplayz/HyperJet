"use strict";

// HyperJet v2 branded error page and automatic tier fallback.
//
// Replaces stock proxy failures with a Material-style HyperJet error card that
// names the reason, the active tier, and the next step. When the active tier
// keeps failing, a countdown switches the tab to the next tier:
//   1 (Scramjet) -> 2 (safe rewrite) -> 3 (Neko Compatibility Mode).
// The router never overrides a tier the user picked by hand.

(function () {
	const CFG = self.HYPERJET_CONFIG || {};
	const Tiers = window.HyperJetTiers;
	if (!Tiers) return;

	const REASONS = {
		"rewrite-crash": "The page could not be rewritten. The upstream HTML or script broke the proxy rewriter.",
		"upstream-timeout": "The upstream site or the proxy egress did not answer in time.",
		"tls-handshake": "The TLS handshake with the upstream site failed.",
		"egress-error": "The proxy egress refused or dropped the connection.",
		"http-block": "The site returned 403 or 503 to the proxy network.",
		challenge: "The site presented an anti-bot or CAPTCHA check that cannot finish inside a proxy page.",
		"auth-wall":
			"This sign-in flow blocks Service Worker proxy pages. Use Compatibility Mode (a real Chromium desktop over your SOCKS5 egress) to finish signing in.",
		"launch-error": "HyperJet could not open this address.",
		unknown: "This page failed to load through the active tier.",
	};
	const AUTO_FALLBACK_SECONDS = 5;
	const CHECK_INTERVAL_MS = 1500;
	const iframe = document.getElementById("sj-frame");
	const sessionShell = document.getElementById("session-shell");
	const address = document.getElementById("sj-address");
	const form = document.getElementById("sj-form");
	const shellError = document.getElementById("sj-error");

	let overlay = null;
	let parts = null;
	let active = null;
	let checkTimer = null;
	let lastChallengeKey = "";
	let pendingAuthWall = null;

	function compatConfig() {
		const compat = CFG.compatibility || {};
		return {
			enabled: compat.enabled !== false,
			url: compat.url || "/compat/",
			label: compat.label || "Compatibility Mode",
		};
	}

	function currentTarget() {
		try {
			const url = new URL(iframe.contentWindow.location.href);
			const prefix = CFG.proxy?.prefix || "/scramjet/";
			if (url.origin === location.origin && url.pathname.startsWith(prefix)) {
				let decoded = decodeURIComponent(url.pathname.slice(prefix.length));
				if (url.search) decoded += url.search;
				if (url.hash) decoded += url.hash;
				const target = new URL(decoded);
				if (target.protocol === "http:" || target.protocol === "https:") return target.href;
			}
		} catch {}
		if (address && address.value) return address.value;
		return "";
	}

	function hostOfUrl(url) {
		try {
			return new URL(url).hostname.toLowerCase();
		} catch {
			return "";
		}
	}

	function classifyError(message) {
		const text = String(message || "").toLowerCase();
		if (!text) return "unknown";
		if (text.includes("timeout") || text.includes("timed out")) return "upstream-timeout";
		if (text.includes("tls") || text.includes("certificate") || text.includes("handshake")) return "tls-handshake";
		if (text.includes("403") || text.includes("503") || text.includes("blocked") || text.includes("forbidden")) {
			return "http-block";
		}
		if (text.includes("rewrite") || text.includes("wasm") || text.includes("rewriter")) return "rewrite-crash";
		if (
			text.includes("wisp") ||
			text.includes("socks") ||
			text.includes("mux") ||
			text.includes("websocket") ||
			text.includes("econn") ||
			text.includes("network")
		) {
			return "egress-error";
		}
		return "unknown";
	}

	function buildOverlay() {
		if (overlay) return overlay;
		overlay = document.createElement("div");
		overlay.id = "hj-error-overlay";
		overlay.className = "hj-error-overlay";
		overlay.hidden = true;
		overlay.setAttribute("role", "alertdialog");
		overlay.setAttribute("aria-modal", "true");
		overlay.setAttribute("aria-labelledby", "hj-error-title");
		overlay.innerHTML =
			'<section class="hj-error-card">' +
			'<img alt="HyperJet" class="hj-error-logo" id="hj-error-logo" />' +
			'<span class="hj-error-chip" id="hj-error-chip"></span>' +
			'<h1 class="hj-error-title" id="hj-error-title">This page did not load</h1>' +
			'<p class="hj-error-reason" id="hj-error-reason"></p>' +
			'<p class="hj-error-target" id="hj-error-target"></p>' +
			'<p class="hj-error-timer" id="hj-error-timer" role="status"></p>' +
			'<div class="hj-error-actions">' +
			'<button type="button" class="hj-btn primary" id="hj-error-retry">Retry</button>' +
			'<button type="button" class="hj-btn tonal" id="hj-error-next">Force next tier</button>' +
			'<button type="button" class="hj-btn" id="hj-error-neko">Open in Neko Compatibility Mode</button>' +
			'<button type="button" class="hj-btn" id="hj-error-inspect">Inspect in DevTools</button>' +
			'<button type="button" class="hj-btn" id="hj-error-details" aria-expanded="false">Details</button>' +
			"</div>" +
			'<pre class="hj-error-details" id="hj-error-detail-text" hidden></pre>' +
			"</section>";
		document.body.appendChild(overlay);
		parts = {
			chip: overlay.querySelector("#hj-error-chip"),
			reason: overlay.querySelector("#hj-error-reason"),
			target: overlay.querySelector("#hj-error-target"),
			timer: overlay.querySelector("#hj-error-timer"),
			retry: overlay.querySelector("#hj-error-retry"),
			next: overlay.querySelector("#hj-error-next"),
			neko: overlay.querySelector("#hj-error-neko"),
			inspect: overlay.querySelector("#hj-error-inspect"),
			logo: overlay.querySelector("#hj-error-logo"),
			details: overlay.querySelector("#hj-error-details"),
			detailText: overlay.querySelector("#hj-error-detail-text"),
		};
		// Use the bitmap logo when the deployment ships it, else the SVG logo.
		parts.logo.addEventListener("error", () => {
			if (parts.logo.dataset.fallback) return;
			parts.logo.dataset.fallback = "1";
			parts.logo.src = "/hyperjet-logo.svg";
		});
		parts.logo.src = "/hyperjet.png";
		parts.retry.addEventListener("click", () => {
			const target = active?.target || currentTarget();
			hide();
			reloadTarget(target);
		});
		parts.next.addEventListener("click", () => {
			if (!active) return;
			const next = Tiers.nextTier(active.tier);
			applyTier(next, { manual: true });
		});
		parts.neko.addEventListener("click", () => {
			openCompat();
		});
		parts.inspect.addEventListener("click", () => {
			if (window.HyperJetDevTools) window.HyperJetDevTools.open();
		});
		parts.details.addEventListener("click", () => {
			const open = parts.detailText.hidden;
			parts.detailText.hidden = !open;
			parts.details.setAttribute("aria-expanded", open ? "true" : "false");
		});
		return overlay;
	}

	function openCompat() {
		const compat = compatConfig();
		if (!compat.enabled) return false;
		// Do not pass "noopener": window.open() always returns null with that
		// feature, so a popup blocked by the browser is indistinguishable from a
		// success. Sever the opener right after opening instead.
		const win = window.open(compat.url, "_blank");
		if (!win) return false;
		try {
			win.opener = null;
		} catch {}
		return true;
	}

	function reloadTarget(target) {
		if (!target || !form || !address) return;
		address.value = target;
		form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	}

	function hide() {
		if (active && active.timer) clearInterval(active.timer);
		active = null;
		pendingAuthWall = null;
		if (overlay) overlay.hidden = true;
		lastChallengeKey = "";
	}

	function render() {
		if (!active || !parts) return;
		const compat = compatConfig();
		const tierLabel = Tiers.tierLabel(active.tier);
		parts.chip.textContent = tierLabel;
		parts.reason.textContent = REASONS[active.reasonKey] || REASONS.unknown;
		try {
			const host = Tiers.hostOf(active.target);
			parts.target.textContent = host ? host + (active.target.startsWith("https:") ? " · encrypted" : "") : active.target;
		} catch {
			parts.target.textContent = active.target || "";
		}
		parts.neko.hidden = !compat.enabled;
		parts.inspect.hidden = !window.HyperJetDevTools;
		parts.next.disabled = active.tier >= 3 || (active.tier === 2 && !compat.enabled);
		parts.next.textContent = active.tier >= 3 ? "No lower tier" : "Force next tier";
		parts.detailText.textContent = active.detail || "";
		parts.detailText.hidden = true;
		parts.details.setAttribute("aria-expanded", "false");
	}

	async function applyTier(tier, { manual = false } = {}) {
		if (!active) return;
		const target = active.target;
		const resolved = Tiers.clampTier(tier);
		if (resolved === 3) {
			const compat = compatConfig();
			if (!compat.enabled) return;
			await Tiers.setTier(target, 3, { manual });
			await Tiers.postTierToServiceWorker(3);
			if (parts) parts.timer.textContent = "Opening " + compat.label + " in a new tab…";
			const opened = openCompat();
			if (!opened && parts) {
				parts.timer.textContent =
					"The browser blocked the automatic tab. Click \"Open in Neko Compatibility Mode\" or allow popups for this site.";
			}
			return;
		}
		await Tiers.setTier(target, resolved, { manual });
		await Tiers.postTierToServiceWorker(resolved);
		hide();
		reloadTarget(target);
	}

	async function reportError(reasonKey, detail, { auto = true, preferCompat = false } = {}) {
		if (sessionShell && sessionShell.hidden) return;
		const target = currentTarget();
		if (!target) return;
		const tier = Tiers.clampTier(await Tiers.getTier(target));
		const manual = await Tiers.isManual(target);
		buildOverlay();
		active = {
			target,
			host: Tiers.hostOf(target),
			tier,
			reasonKey: reasonKey in REASONS ? reasonKey : "unknown",
			detail: detail || "",
			timer: null,
		};
		render();
		overlay.hidden = false;
		if (parts.retry) parts.retry.focus();

		const compat = compatConfig();
		// Hard auth/OAuth walls jump straight to Neko Compatibility Mode instead
		// of trying the stock rewrite tier first.
		let next = Tiers.nextTier(tier);
		if (preferCompat && compat.enabled && tier < 3) next = 3;
		const canFallback = auto && !manual && tier < 3 && !(next === 3 && !compat.enabled);
		if (!canFallback) {
			parts.timer.textContent = "";
			return;
		}
		let remaining = AUTO_FALLBACK_SECONDS;
		const updateTimer = () => {
			parts.timer.textContent =
				next === 3
					? "Opening " + compat.label + " in " + remaining + "s. Press Retry or pick a tier to stop."
					: "Falling back to " + Tiers.tierLabel(next) + " in " + remaining + "s. Press Retry or pick a tier to stop.";
		};
		updateTimer();
		active.timer = setInterval(() => {
			remaining -= 1;
			if (remaining > 0) {
				updateTimer();
				return;
			}
			clearInterval(active.timer);
			active.timer = null;
			applyTier(next, { manual: false });
		}, 1000);
	}

	function scanDocument() {
		if (sessionShell && sessionShell.hidden) {
			hide();
			return;
		}
		checkPendingAuthWall();
		if (active) return;
		let doc;
		try {
			doc = iframe?.contentDocument;
		} catch {
			return;
		}
		if (!doc) return;
		const title = (doc.title || "").toLowerCase();
		const body = (doc.body?.innerText || "").slice(0, 8000).toLowerCase();
		const has = (selector) => {
			try {
				return !!doc.querySelector(selector);
			} catch {
				return false;
			}
		};

		const challenge =
			title.includes("just a moment") ||
			title.includes("attention required") ||
			title.includes("checking your browser") ||
			body.includes("verify you are human") ||
			body.includes("checking if the site connection is secure") ||
			body.includes("enable javascript and cookies to continue") ||
			has("#challenge-form") ||
			has("#challenge-running") ||
			has(".cf-turnstile") ||
			has('iframe[src*="challenges.cloudflare.com"]') ||
			has('iframe[src*="google.com/recaptcha"]') ||
			has('iframe[src*="hcaptcha.com"]');

		if (challenge) {
			const target = currentTarget();
			const key = target + ":challenge";
			if (key !== lastChallengeKey) {
				lastChallengeKey = key;
				const preferCompat = /accounts\.google\.com|accounts\.spotify\.com\/login/i.test(String(target || ""));
				reportError("challenge", "Anti-bot or CAPTCHA check detected at " + target, { auto: true, preferCompat });
			}
			return;
		}

		const markers = [
			"scramjet error",
			"failed to rewrite",
			"error while rewriting",
			"wisp connection failed",
			"could not connect to wisp",
			"mux task ended",
		];
		for (const marker of markers) {
			if (body.includes(marker) || title.includes(marker)) {
				reportError(classifyError(marker), "Detected in page output: " + marker, { auto: true });
				return;
			}
		}
	}

	function sameHost(url, target) {
		if (!url || !target) return true;
		try {
			return new URL(url).hostname.toLowerCase() === Tiers.hostOf(target);
		} catch {
			return false;
		}
	}

	// A form POST or in-page navigation can reach an auth host before the
	// iframe load event updates the shell address. Keep that wall until the
	// iframe lands on the matching host, then show the card.
	function checkPendingAuthWall() {
		if (!pendingAuthWall) return;
		if (Date.now() - pendingAuthWall.at > 10000) {
			pendingAuthWall = null;
			return;
		}
		const target = currentTarget();
		if (!target || Tiers.hostOf(target) !== pendingAuthWall.host) return;
		const reason = pendingAuthWall.reason || "This sign-in flow needs Compatibility Mode.";
		pendingAuthWall = null;
		reportError("auth-wall", reason, { auto: true, preferCompat: true });
	}

	function onServiceWorkerMessage(event) {
		const data = event.data;
		if (!data || typeof data !== "object") return;
		if (data.type === "hyperjet:fetch-error") {
			const target = currentTarget();
			if (!sameHost(data.url, target)) return;
			reportError(classifyError(data.reason || data.message), String(data.reason || data.message || ""), { auto: true });
		} else if (data.type === "hyperjet:auth-wall") {
			const target = currentTarget();
			// Hard walls can fire from embedded auth iframes (for example the
			// Google sign-in frame on YouTube). Compare parsed hostnames so URL
			// query parameters such as continue=youtube.com never match.
			if (sameHost(data.url, target)) {
				pendingAuthWall = null;
				reportError("auth-wall", String(data.reason || "This sign-in flow needs Compatibility Mode."), {
					auto: true,
					preferCompat: true,
				});
			} else {
				const host = hostOfUrl(data.url);
				if (host) {
					pendingAuthWall = {
						host,
						reason: String(data.reason || ""),
						at: Date.now(),
					};
				}
			}
		}
	}

	function setupListeners() {
		if (navigator.serviceWorker) {
			navigator.serviceWorker.addEventListener("message", onServiceWorkerMessage);
		}
		if (iframe) {
			iframe.addEventListener("load", () => {
				// A finished navigation clears a stale error card for another page.
				// An auth wall stays up across same-host redirects (for example
				// accounts.google.com -> accounts.google.com/ServiceLogin).
				if (active) {
					const current = currentTarget();
					if (!(active.reasonKey === "auth-wall" && Tiers.hostOf(current) === active.host)) {
						if (current !== active.target) hide();
					}
				}
				checkPendingAuthWall();
			});
		}
		Tiers.onChange((detail) => {
			if (detail?.type === "tier-change" && active && detail.host === active.host) {
				active.tier = detail.tier;
				render();
			}
		});
		document.addEventListener("hyperjet:tier-manual", (event) => {
			const detail = event.detail || {};
			hide();
			toast("Switching to " + (detail.label || Tiers.tierLabel(detail.tier)));
			applyManualSwitch(detail.target, detail.tier);
		});
		if (shellError) {
			const observer = new MutationObserver(() => {
				const text = (shellError.textContent || "").trim();
				if (text) reportError("launch-error", text, { auto: false });
			});
			observer.observe(shellError, { childList: true, characterData: true, subtree: true });
		}
		checkTimer = setInterval(scanDocument, CHECK_INTERVAL_MS);
	}

	async function applyManualSwitch(target, tier) {
		const resolved = Tiers.clampTier(tier);
		await Tiers.postTierToServiceWorker(resolved);
		if (!target) return;
		if (resolved === 3) {
			openCompat();
			return;
		}
		reloadTarget(target);
	}

	let toastTimer = null;
	function toast(message) {
		let node = document.getElementById("hj-toast");
		if (!node) {
			node = document.createElement("div");
			node.id = "hj-toast";
			node.className = "hj-toast";
			node.setAttribute("role", "status");
			document.body.appendChild(node);
		}
		node.textContent = message;
		node.dataset.show = "true";
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {
			node.dataset.show = "false";
		}, 2200);
	}

	setupListeners();

	window.HyperJetErrorPage = {
		show: reportError,
		hide,
		reload: () => reloadTarget(currentTarget()),
		isOpen: () => !!active,
	};
})();
