"use strict";

// HyperJet service worker.
//
// Pipeline:
//   - Requests outside the Scramjet prefix go straight to the network.
//   - Binary media (image/font/audio/video/track) streams raw bytes from the
//     encrypted Wisp transport, with no HTML/JS rewriting and no buffering.
//   - Same-origin JavaScript is fetched through BareClient, rewritten by a
//     pool of dedicated Wasm workers hosted by the HyperJet shell page, then
//     stored in Cache API + IndexedDB if it is a fingerprinted, immutable
//     build artifact.
//   - Everything else (documents, CSS, workers, POST, etc.) uses stock
//     Scramjet with full header/HTML/CSS/JS rewriting.

importScripts(
	"/config.js",
	"/hyperjet/cache.js",
	"/scram/scramjet.all.js"
);

const HJ = self.HYPERJET_CONFIG;
const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker();

// Internal module 37 of the patched Scramjet 1.1.0 bundle. Exposes setConfig
// (Nk), loadCodecs (Ec), codec decode (P_), and related helpers.
const scramjetCore = typeof self.$hyperjetRequire === "function" ? self.$hyperjetRequire(37) : null;

const edge = HJ.features.edgeCache ? new HyperJetEdgeCache(HJ.cache) : null;

const BINARY_DESTINATIONS = new Set(["image", "font", "audio", "video", "track"]);

// Headers from the target that must never reach the browser. Same intent as
// Scramjet's SEC_HEADERS plus hop-by-hop and origin-policy headers that would
// apply to the HyperJet origin instead of the target.
const SKIP_RESPONSE_HEADERS = new Set([
	"cross-origin-embedder-policy",
	"cross-origin-opener-policy",
	"cross-origin-resource-policy",
	"content-security-policy",
	"content-security-policy-report-only",
	"expect-ct",
	"feature-policy",
	"origin-isolation",
	"strict-transport-security",
	"upgrade-insecure-requests",
	"x-content-type-options",
	"x-download-options",
	"x-frame-options",
	"x-permitted-cross-domain-policies",
	"x-powered-by",
	"x-xss-protection",
	"clear-site-data",
	"permissions-policy",
	"alt-svc",
	"public-key-pins",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"set-cookie",
]);

// Headers from the browser request that must not be forwarded as-is. Referer,
// Origin, Cookie, and Sec-Fetch-* are rebuilt from the target and emulated
// state below.
const SKIP_REQUEST_HEADERS = new Set([
	"host",
	"connection",
	"content-length",
	"cookie",
	"referer",
	"origin",
	"accept-encoding",
	"sec-fetch-site",
	"sec-fetch-mode",
	"sec-fetch-dest",
	"sec-fetch-user",
	"upgrade-insecure-requests",
	"service-worker",
	"x-hyperjet-prefetch",
]);

self.addEventListener("install", () => {
	self.skipWaiting();
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			const keep = new Set([HJ.cache.name]);
			for (const name of await caches.keys()) {
				if (name.startsWith("hyperjet-edge-") && !keep.has(name)) {
					await caches.delete(name).catch(() => {});
				}
			}
			await self.clients.claim();
		})()
	);
});

self.addEventListener("fetch", (event) => {
	event.respondWith(handleRequest(event));
});

self.addEventListener("message", (event) => {
	const data = event.data;
	if (!data || typeof data.type !== "string" || !data.type.startsWith("hyperjet:") || !edge) return;
	if (data.type === "hyperjet:cache-stats") {
		event.waitUntil(
			edge
				.stats()
				.then((stats) => event.source?.postMessage({ type: "hyperjet:cache-stats", id: data.id, stats }))
				.catch((err) => event.source?.postMessage({ type: "hyperjet:cache-stats", id: data.id, error: String(err) }))
		);
	} else if (data.type === "hyperjet:cache-clear") {
		event.waitUntil(
			edge
				.clear()
				.then(() => event.source?.postMessage({ type: "hyperjet:cache-clear", id: data.id, ok: true }))
				.catch((err) => event.source === undefined ? undefined : event.source?.postMessage({ type: "hyperjet:cache-clear", id: data.id, error: String(err) }))
		);
	}
});
