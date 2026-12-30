"use strict";

const CFG = self.HYPERJET_CONFIG;
const form = document.getElementById("sj-form");
const address = document.getElementById("sj-address");
const searchEngine = document.getElementById("sj-search-engine");
const error = document.getElementById("sj-error");
const errorCode = document.getElementById("sj-error-code");
const bookmarks = document.getElementById("bookmarks");
const isolationBadge = document.getElementById("isolation-badge");
const compatLink = document.getElementById("compat-link");
const landing = document.getElementById("landing");
const sessionShell = document.getElementById("session-shell");
const sessionHome = document.getElementById("session-home");
const sessionReload = document.getElementById("session-reload");
const sessionUrl = document.getElementById("session-url");
const iframe = document.getElementById("sj-frame");

const { ScramjetController } = $scramjetLoadController();
const scramjet = new ScramjetController({
	prefix: CFG.proxy.prefix,
	files: CFG.proxy.files,
});
const controllerReady = scramjet.init();
const connection = new BareMux.BareMuxConnection("/baremux/worker.js");

let transportPromise = null;
let frame = null;

function wispUrl() {
	return (location.protocol === "https:" ? "wss" : "ws") + "://" + location.host + CFG.proxy.wispUrl;
}

async function ensureTransport() {
	if (!transportPromise) {
		transportPromise = (async () => {
			const transportPath = CFG.proxy.transportUrl;
			const current = await connection.getTransport().catch(() => null);
			if (current !== transportPath) {
				await connection.setTransport(transportPath, [
					{
						wisp: wispUrl(),
						wisp_v2: true,
						udp_extension_required: false,
					},
				]);
			}
			await controllerReady;
		})().catch((err) => {
			transportPromise = null;
			throw err;
		});
	}
	return transportPromise;
}

function showError(message, err) {
	error.textContent = message;
	errorCode.textContent = err ? (err.stack || err.message || String(err)) : "";
}

function hideError() {
	error.textContent = "";
	errorCode.textContent = "";
}

function showSession(url) {
	landing.hidden = true;
	sessionShell.hidden = false;
	document.body.classList.add("session-open");
	sessionUrl.textContent = url;
	sessionUrl.title = url;
	if (!frame) {
		frame = scramjet.createFrame(iframe);
		frame.frame.id = "sj-frame";
	}
}

function showLanding() {
	sessionShell.hidden = true;
	landing.hidden = false;
	document.body.classList.remove("session-open");
}

async function launch(rawInput) {
	hideError();
	try {
		const controlled = await registerSW();
		if (!controlled) {
			throw new Error("The service worker did not take control. Reload the page and try again.");
		}
		await ensureTransport();

		const target = search(rawInput.trim(), CFG.proxy.searchTemplate);
		showSession(target);
		frame.go(target);
	} catch (err) {
		showLanding();
		showError("Could not open this address.", err);
		console.error("[hyperjet]", err);
	}
}

form.addEventListener("submit", (event) => {
	event.preventDefault();
	if (!address.value.trim()) return;
	launch(address.value);
});

sessionHome.addEventListener("click", showLanding);
sessionReload.addEventListener("click", () => {
	try {
		frame?.frame?.contentWindow?.location?.reload();
	} catch {
		// Cross-origin frames can deny reload; re-navigate the current target.
		if (sessionUrl.textContent) frame?.go(sessionUrl.textContent);
	}
});

function renderBookmarks() {
	for (const bookmark of CFG.bookmarks || []) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "bookmark";
		button.textContent = bookmark.label;
		button.title = bookmark.url;
		button.dataset.hyperjetUrl = bookmark.url;
		button.addEventListener("click", () => {
			address.value = bookmark.url;
			launch(bookmark.url);
		});
		bookmarks.appendChild(button);
	}
}

function renderCompatibility() {
	if (!CFG.compatibility?.enabled) {
		compatLink.hidden = true;
		return;
	}
	compatLink.href = CFG.compatibility.url;
	compatLink.textContent = CFG.compatibility.label;
	compatLink.title = CFG.compatibility.hint || "";
	compatLink.hidden = false;
}

function renderIsolation() {
	const isolated = self.crossOriginIsolated === true;
	isolationBadge.textContent = "Isolation: " + (isolated ? "on" : "off");
	isolationBadge.dataset.state = isolated ? "on" : "off";
	isolationBadge.title = isolated
		? "SharedArrayBuffer is available to the worker rewriter pool."
		: "COOP/COEP headers are missing; the rewriter pool still works without the shared scheduler.";
}

/**
 * Warm the Wisp path for a URL without downloading a page body. Called by
 * prefetch.js after a short hover intent.
 */
window.hyperjetWarmUrl = async (raw) => {
	const controlled = await registerSW();
	if (!controlled) return;
	await ensureTransport();
	const target = search(raw, CFG.proxy.searchTemplate);
	const encoded = scramjet.encodeUrl(new URL(target));
	await fetch(encoded, {
		method: "HEAD",
		mode: "cors",
		credentials: "omit",
		cache: "no-store",
		headers: { "X-HyperJet-Prefetch": "1" },
	});
};

window.hyperjetEnsureTransport = ensureTransport;

searchEngine.value = CFG.proxy.searchTemplate;
renderBookmarks();
renderCompatibility();
renderIsolation();

// Register and warm the transport while the user reads the landing page.
window.hyperjetReady = registerSW()
	.then(async (controlled) => {
		if (controlled) await ensureTransport();
	})
	.catch((err) => {
		console.debug("[hyperjet] background warm-up skipped:", err?.message || err);
	});
