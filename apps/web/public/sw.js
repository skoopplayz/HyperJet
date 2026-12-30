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

/**
 * Remove cookie attributes that make browsers reject or drop a cookie on the
 * proxy origin. The virtual per-origin jar still scopes the cookie by URL.
 */
function sanitizeSetCookie(raw, url) {
	const text = String(raw || "");
	const parts = text.split(";");
	if (!parts.length || !parts[0].trim()) return text;
	const out = [parts[0].trim()];
	for (let i = 1; i < parts.length; i++) {
		const attr = parts[i].trim();
		if (!attr) continue;
		const eq = attr.indexOf("=");
		const name = (eq === -1 ? attr : attr.slice(0, eq)).trim().toLowerCase();
		if (name === "domain" || name === "partitioned") continue;
		if (name === "samesite") {
			out.push("SameSite=Lax");
			continue;
		}
		out.push(attr);
	}
	return out.join("; ");
}

// Virtualize Set-Cookie into Scramjet's per-origin jar with sanitized flags,
// and make sure messages sent to proxied pages carry the same sanitized value.
function installCookieVirtualization() {
	const store = scramjet.cookieStore;
	if (store && typeof store.setCookies === "function") {
		const originalSetCookies = store.setCookies.bind(store);
		store.setCookies = (cookies, url) => {
			const list = Array.isArray(cookies) ? cookies : [cookies];
			return originalSetCookies(
				list.map((cookie) => sanitizeSetCookie(cookie, url)),
				url
			);
		};
	}
	if (typeof scramjet.dispatch === "function") {
		const originalDispatch = scramjet.dispatch.bind(scramjet);
		scramjet.dispatch = (client, message) => {
			if (message && message.scramjet$type === "cookie" && message.cookie) {
				message = { ...message, cookie: sanitizeSetCookie(message.cookie, message.url) };
			}
			return originalDispatch(client, message);
		};
	}
}

installCookieVirtualization();

// Active fallback tier reported by the shell. Tier 2 uses the stock Scramjet
// rewrite path only (no worker rewrite, no binary fast path, no edge cache).
let runtimeTier = 1;

// Developer tools telemetry: network and rewrite events go to the shell over a
// BroadcastChannel. The drawer listens; nothing else is affected.
const devChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("hyperjet-devtools") : null;

function devEmit(payload) {
	if (!devChannel) return;
	try {
		devChannel.postMessage(payload);
	} catch {}
}

const BINARY_DESTINATIONS = new Set(["image", "font", "audio", "video", "track"]);

// Auth, login, OAuth, CAPTCHA, and API traffic must never be replayed from the
// edge cache. This pattern is checked against the decoded target URL.
const AUTH_URL_PATTERN = /(accounts\.google\.com|spotify\.com\/api|discord\.com\/api|instagram\.com\/api|oauth|login|signin|auth|token|csrf|captcha|turnstile)/i;

// Destinations whose response body needs Scramjet's HTML/CSS/JS rewriter.
// Other destinations (fetch/XHR, images, media) can use the direct live path.
const REWRITE_DESTINATIONS = new Set(["document", "iframe", "script", "worker", "sharedworker", "style"]);

// Hard anti-bot / OAuth walls that need Neko Compatibility Mode handoff.
const HARD_AUTH_WALLS = [
	{
		host: "accounts.google.com",
		test: () => true,
		reason: "Google Accounts blocks sign-in inside Service Worker proxy pages. Use Compatibility Mode to sign in.",
	},
	{
		host: "accounts.spotify.com",
		test: (path) => /\/login(?:[/?#]|$)/i.test(path),
		reason: "Spotify login blocks Service Worker proxy pages. Use Compatibility Mode to sign in.",
	},
];
const AUTH_FAILURE_WINDOW_MS = 60000;
const AUTH_FAILURE_THRESHOLD = 2;
const AUTH_WALL_THROTTLE_MS = 15000;
const authFailureWindows = new Map();
const authWallNotifiedAt = new Map();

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
	if (!data || typeof data !== "object" || typeof data.type !== "string") return;
	if (data.type === "hyperjet:tier") {
		runtimeTier = data.tier === 2 || data.tier === 3 ? data.tier : 1;
		return;
	}
	if (!data.type.startsWith("hyperjet:") || !edge) return;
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
				.catch((err) => event.source?.postMessage({ type: "hyperjet:cache-clear", id: data.id, error: String(err) }))
		);
	}
});

// Tell the shell that a proxied request failed so it can show the branded
// HyperJet error page and start the tier fallback countdown.
async function notifyFetchError(url, err) {
	try {
		const reason = String((err && (err.message || err)) || "request failed");
		const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
		for (const client of clients) {
			try {
				client.postMessage({
					type: "hyperjet:fetch-error",
					url,
					reason,
					tier: runtimeTier,
				});
			} catch {}
		}
	} catch {}
}

function emitNetwork(request, ctx, response, started, failure) {
	if (!devChannel) return;
	const headers = response ? response.headers : null;
	const path = headers?.get("X-HyperJet-Path") || (failure ? "error" : "scramjet");
	const cache = headers?.get("X-HyperJet-Cache") || (runtimeTier === 2 ? "disabled" : "");
	devEmit({
		type: "network",
		ts: Date.now(),
		method: request.method,
		url: request.url,
		target: ctx ? ctx.targetUrl : request.url,
		destination: (ctx && ctx.destination) || request.destination || "",
		tier: runtimeTier,
		status: response ? response.status : 0,
		path: path.toLowerCase(),
		cache: cache.toLowerCase(),
		ms: Math.round(performance.now() - started),
		error: failure ? String(failure.message || failure) : "",
	});
}

async function handleRequest(event) {
	const request = event.request;
	const started = performance.now();
	let ctx = null;
	try {
		await scramjet.loadConfig();
		if (!scramjet.config) return fetch(request);
		const wasmUrl = location.origin + scramjet.config.files.wasm;
		// Keep the raw Wasm file available for preload and for the rewriter
		// workers. Plain script requests still get Scramjet's JS wrapper.
		if (request.url === wasmUrl && request.destination !== "script") return fetch(request);
		if (!scramjet.route(event)) return fetch(request);

		ctx = parseProxyRequest(request);
		if (!ctx) return scramjet.fetch(event);

		event.waitUntil(trackHardAuth(request, ctx));
		const produce = () => produceResponse(event, ctx);
		const plan = planRequest(request, ctx);
		const response = edge && plan ? await edge.fetchAndCache(event, plan, produce) : await produce();
		event.waitUntil(trackAuthFailures(request, ctx, response));
		emitNetwork(request, ctx, response, started, null);
		return response;
	} catch (err) {
		emitNetwork(request, ctx, null, started, err);
		console.warn("[hyperjet] request failed:", request.url, err?.message || err);
		const prefix = scramjet.config?.prefix || HJ.proxy.prefix;
		if (request.url.startsWith(location.origin + prefix)) {
			notifyFetchError(request.url, err);
			return Response.error();
		}
		// Never let an engine error break the static shell or compatibility UI.
		try {
			return await fetch(request);
		} catch {
			return Response.error();
		}
	}
}

function decodeCodec(value) {
	if (!value) return "";
	if (scramjetCore && typeof scramjetCore.P_ === "function") {
		try {
			const decoded = scramjetCore.P_(value);
			if (typeof decoded === "string") return decoded;
		} catch {}
	}
	try {
		return decodeURIComponent(value);
	} catch {
		return "";
	}
}

/** Decode a proxied URL whose control query parameters were already removed. */
function decodeProxiedUrl(url, prefix) {
	const prefixed = location.origin + prefix;
	let hash = "";
	if (url.hash.length > 1) {
		const decodedHash = decodeCodec(url.hash.slice(1));
		if (decodedHash) hash = "#" + decodedHash;
	}
	const bare = new URL(url.href);
	bare.hash = "";
	if (!bare.href.startsWith(prefixed)) return null;
	const target = decodeCodec(bare.href.slice(prefixed.length));
	if (!target) return null;
	return target + hash;
}

function unrewriteToUrl(raw) {
	try {
		const url = new URL(raw);
		const prefix = scramjet.config.prefix;
		if (!raw.startsWith(location.origin + prefix)) return null;
		const decoded = decodeProxiedUrl(url, prefix);
		if (!decoded) return null;
		const target = new URL(decoded);
		return target.protocol === "http:" || target.protocol === "https:" ? target : null;
	} catch {
		return null;
	}
}

function parseProxyRequest(request) {
	const config = scramjet.config;
	const prefix = config.prefix;
	const origin = location.origin;
	if (!request.url.startsWith(origin + prefix)) return null;

	let url;
	try {
		url = new URL(request.url);
	} catch {
		return null;
	}
	if (url.origin !== origin || !url.pathname.startsWith(prefix)) return null;

	let scriptType = "";
	const extraParams = [];
	for (const [param, value] of [...url.searchParams.entries()]) {
		switch (param) {
			case "type":
				scriptType = value;
				break;
			case "dest":
				break;
			case "topFrame":
			case "parentFrame":
				break;
			default:
				extraParams.push([param, value]);
				break;
		}
		url.searchParams.delete(param);
	}

	const decoded = decodeProxiedUrl(url, prefix);
	if (!decoded) return null;
	let target;
	try {
		target = new URL(decoded);
	} catch {
		return null;
	}
	if (target.protocol !== "http:" && target.protocol !== "https:") return null;
	for (const [param, value] of extraParams) target.searchParams.set(param, value);
	// Never let the proxy escape back to its own origin.
	if (target.origin === origin) return null;

	return {
		target,
		targetUrl: target.href,
		scriptType,
		module: scriptType === "module",
		destination: request.destination || "",
	};
}

function shouldBypassEdge(request, ctx) {
	return request.method !== "GET" || AUTH_URL_PATTERN.test(ctx.targetUrl);
}

function planRequest(request, ctx) {
	if (!edge || runtimeTier === 2 || request.method !== "GET") return null;
	// Never let a cached CSRF token, nonce, or session payload answer auth traffic.
	if (AUTH_URL_PATTERN.test(ctx.targetUrl)) return null;
	if (request.headers.has("range")) return null;
	if (request.cache === "no-store") return null;
	const bypassLookup = request.cache === "reload" || request.cache === "no-cache";

	if (BINARY_DESTINATIONS.has(ctx.destination)) {
		return {
			key: request.url,
			kind: "binary",
			fingerprinted: HyperJetEdgeCache.looksFingerprinted(ctx.targetUrl),
			targetUrl: ctx.targetUrl,
			bypassLookup,
		};
	}

	if (ctx.destination === "script" && HJ.features.workerRewrites) {
		const fingerprinted = HyperJetEdgeCache.looksFingerprinted(ctx.targetUrl);
		if (!fingerprinted) return null;
		return {
			key: request.url,
			kind: "script",
			fingerprinted: true,
			targetUrl: ctx.targetUrl,
			bypassLookup,
		};
	}

	return null;
}

async function produceResponse(event, ctx) {
	const request = event.request;
	const auth = AUTH_URL_PATTERN.test(ctx.targetUrl);

	if (shouldBypassEdge(request, ctx)) {
		// Non-GET and auth/login/API/captcha URLs always go live. They never
		// read or write the edge cache.
		if (REWRITE_DESTINATIONS.has(ctx.destination)) {
			// Keep the original navigation Request. Rebuilding it with
			// `new Request(request, ...)` drops `destination`, which makes
			// Scramjet skip document rewriting and lets frame-blocking headers
			// or raw HTML through to the iframe.
			return stockScramjetFetch(event, request);
		}
		try {
			return await fetchLiveBypass(event, ctx, auth);
		} catch (err) {
			console.warn("[hyperjet] live bypass failed, using stock fetch:", err?.message || err);
			return stockScramjetFetch(event, auth ? requestWithAuthReferrer(request, ctx) : request);
		}
	}

	if (runtimeTier !== 2 && HJ.features.workerRewrites && ctx.destination === "script" && request.method === "GET") {
		try {
			return await fetchScriptWithWorker(event, ctx);
		} catch (err) {
			console.warn("[hyperjet] worker rewrite failed, using stock rewriter:", err?.message || err);
			return stockScramjetFetch(event, request);
		}
	}

	if (runtimeTier !== 2 && HJ.features.binaryFastPath && BINARY_DESTINATIONS.has(ctx.destination) && request.method === "GET") {
		try {
			return await fetchBinaryFast(event, ctx);
		} catch (err) {
			console.warn("[hyperjet] binary fast path failed, using stock fetch:", err?.message || err);
			return stockScramjetFetch(event, request);
		}
	}

	return stockScramjetFetch(event, request);
}

function proxyUrlFor(targetUrl) {
	const prefix = scramjet.config?.prefix || HJ.proxy.prefix;
	if (scramjetCore && typeof scramjetCore.hD === "function") {
		try {
			return location.origin + prefix + scramjetCore.hD(String(targetUrl));
		} catch {}
	}
	return location.origin + prefix + encodeURIComponent(String(targetUrl));
}

function authReferrerTarget(request, ctx) {
	const clientTarget = request.referrer ? unrewriteToUrl(request.referrer) : null;
	if (clientTarget && clientTarget.origin === ctx.target.origin) return clientTarget.href;
	if (clientTarget) return clientTarget.origin + "/";
	return ctx.target.origin + "/";
}

function requestWithAuthReferrer(request, ctx) {
	if (!AUTH_URL_PATTERN.test(ctx.targetUrl)) return request;
	try {
		return new Request(request, { referrer: proxyUrlFor(authReferrerTarget(request, ctx)) });
	} catch {
		return request;
	}
}

function stripBrowserSetCookie(response) {
	if (!response || !response.headers || !response.headers.has("set-cookie")) return response;
	const headers = new Headers(response.headers);
	headers.delete("set-cookie");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

async function stockScramjetFetch(event, requestOverride) {
	const request = requestOverride || event.request;
	const response = await scramjet.fetch({ request, clientId: event.clientId });
	return stripBrowserSetCookie(response);
}

function isHardAuthWall(target) {
	const host = target.hostname.toLowerCase();
	for (const wall of HARD_AUTH_WALLS) {
		if (host === wall.host && wall.test(target.pathname + target.search)) return wall.reason;
	}
	return "";
}

async function notifyAuthWall(url, reason, hard = true) {
	let key = String(url || "") + "|" + String(reason || "");
	try {
		key = new URL(url).hostname.toLowerCase() + "|" + String(reason || "");
	} catch {}
	const now = Date.now();
	if (now - (authWallNotifiedAt.get(key) || 0) < AUTH_WALL_THROTTLE_MS) return;
	authWallNotifiedAt.set(key, now);
	if (authWallNotifiedAt.size > 200) {
		for (const [entry, ts] of authWallNotifiedAt) {
			if (now - ts > AUTH_WALL_THROTTLE_MS) authWallNotifiedAt.delete(entry);
		}
	}
	try {
		const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
		for (const client of clients) {
			try {
				client.postMessage({
					type: "hyperjet:auth-wall",
					url,
					reason,
					hard,
					tier: runtimeTier,
				});
			} catch {}
		}
	} catch {}
}

async function trackHardAuth(request, ctx) {
	const reason = isHardAuthWall(ctx.target);
	if (!reason) return;
	const navigation =
		ctx.destination === "document" || ctx.destination === "iframe" || request.mode === "navigate";
	const authPost = request.method !== "GET" && request.method !== "HEAD" && AUTH_URL_PATTERN.test(ctx.targetUrl);
	if (navigation || authPost) {
		await notifyAuthWall(ctx.targetUrl, reason, true);
	}
}

async function trackAuthFailures(request, ctx, response) {
	if (!response || !AUTH_URL_PATTERN.test(ctx.targetUrl)) return;
	const status = response.status;
	const target = ctx.target;
	const key = target.hostname.toLowerCase() + target.pathname;
	const now = Date.now();
	if (status === 403 || status === 503) {
		const entry = authFailureWindows.get(key);
		if (!entry || now - entry.firstAt > AUTH_FAILURE_WINDOW_MS) {
			authFailureWindows.set(key, { count: 1, firstAt: now });
		} else {
			entry.count += 1;
			if (entry.count >= AUTH_FAILURE_THRESHOLD) {
				await notifyAuthWall(
					ctx.targetUrl,
					"This login or auth route returned HTTP " + status + " more than once. Use Compatibility Mode to finish signing in.",
					false
				);
			}
		}
	} else if (status >= 200 && status < 400) {
		authFailureWindows.delete(key);
	}
	if (authFailureWindows.size > 500) {
		for (const [entryKey, value] of authFailureWindows) {
			if (now - value.firstAt > AUTH_FAILURE_WINDOW_MS) authFailureWindows.delete(entryKey);
		}
	}
}

async function getClient(event) {
	if (!event.clientId) return null;
	try {
		return await self.clients.get(event.clientId);
	} catch {
		return null;
	}
}

function parseRawUrl(value, fallback) {
	try {
		const url = new URL(value);
		if (url.protocol === "http:" || url.protocol === "https:") return url;
	} catch {}
	return fallback;
}

function getAllRawHeader(rawHeaders, name) {
	if (!rawHeaders) return null;
	const direct = rawHeaders[name];
	if (direct !== undefined) return direct;
	for (const key of Object.keys(rawHeaders)) {
		if (key.toLowerCase() === name) return rawHeaders[key];
	}
	return null;
}

function toRawHeadersObject(rawHeaders) {
	const out = {};
	if (!rawHeaders) return out;
	for (const key of Object.keys(rawHeaders)) {
		out[key.toLowerCase()] = rawHeaders[key];
	}
	return out;
}

function buildUpstreamHeaders(request, ctx) {
	const headers = {};
	for (const [key, value] of request.headers) {
		const lower = key.toLowerCase();
		if (SKIP_REQUEST_HEADERS.has(lower)) continue;
		headers[lower] = value;
	}

	const clientTarget = request.referrer ? unrewriteToUrl(request.referrer) : null;
	const auth = AUTH_URL_PATTERN.test(ctx.targetUrl);
	const method = request.method.toUpperCase();
	if (clientTarget) {
		headers["referer"] =
			clientTarget.origin === ctx.target.origin ? clientTarget.href : clientTarget.origin + "/";
	} else if (auth) {
		headers["referer"] = ctx.target.origin + "/";
	}
	if (auth) {
		// Login/auth POSTs must carry the real target origin (for example
		// https://discord.com), never the HyperJet proxy origin.
		if (method !== "GET" || request.headers.has("origin")) headers["origin"] = ctx.target.origin;
	} else if (request.headers.has("origin")) {
		headers["origin"] = clientTarget ? clientTarget.origin : ctx.target.origin;
	}

	const cookies = scramjet.cookieStore.getCookies(ctx.target, false);
	if (cookies) headers["cookie"] = cookies;

	headers["sec-fetch-dest"] = request.destination || "empty";
	headers["sec-fetch-mode"] = request.mode || "no-cors";
	if (clientTarget) {
		headers["sec-fetch-site"] = clientTarget.origin === ctx.target.origin ? "same-origin" : "cross-site";
	} else {
		headers["sec-fetch-site"] = request.mode === "navigate" ? "none" : "same-origin";
	}
	const fetchUser = request.headers.get("sec-fetch-user");
	if (fetchUser) headers["sec-fetch-user"] = fetchUser;
	if (request.headers.has("upgrade-insecure-requests") || (request.mode === "navigate" && ctx.target.protocol === "https:")) {
		headers["upgrade-insecure-requests"] = "1";
	}

	// BareMux clones the fetch options over a MessagePort. A Headers object is
	// not cloneable and arrives as a non-iterable object; send entry pairs.
	return Object.entries(headers);
}

function buildResponseHeaders(rawHeaders, { rewritten }) {
	const source = toRawHeadersObject(rawHeaders);
	const headers = new Headers();

	for (const [key, value] of Object.entries(source)) {
		if (SKIP_RESPONSE_HEADERS.has(key)) continue;
		if (rewritten && (key === "content-encoding" || key === "content-length" || key === "content-md5")) continue;
		if (value === undefined || value === null) continue;
		if (Array.isArray(value)) {
			for (const item of value) headers.append(key, String(item));
		} else {
			headers.set(key, String(value));
		}
	}

	headers.delete("set-cookie");
	return headers;
}

function noBodyStatus(status) {
	return status === 101 || status === 204 || status === 205 || status === 304;
}

function persistCookieJarLater() {
	try {
		const open = indexedDB.open("$scramjet", 1);
		open.onupgradeneeded = () => {
			const db = open.result;
			// Match Scramjet's own `$scramjet` v1 schema so creating the DB here
			// can never leave the controller missing a store.
			for (const store of ["config", "cookies", "redirectTrackers", "referrerPolicies", "publicSuffixList"]) {
				if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
			}
		};
		open.onerror = () => {};
		open.onsuccess = () => {
			const db = open.result;
			try {
				const tx = db.transaction("cookies", "readwrite");
				tx.objectStore("cookies").put(JSON.parse(scramjet.cookieStore.dump()), "cookies");
				tx.oncomplete = () => db.close();
				tx.onerror = () => db.close();
			} catch {
				db.close();
			}
		};
	} catch {}
}

async function absorbResponseCookies(event, finalUrl, rawHeaders, client) {
	const setCookie = getAllRawHeader(rawHeaders, "set-cookie");
	if (!setCookie) return;
	const list = (Array.isArray(setCookie) ? setCookie : [setCookie]).map((cookie) =>
		sanitizeSetCookie(cookie, finalUrl)
	);
	try {
		scramjet.cookieStore.setCookies(list, finalUrl);
	} catch (err) {
		console.debug("[hyperjet] cookie parse failed:", err?.message || err);
	}
	persistCookieJarLater();

	if (!client) return;
	for (const cookie of list) {
		try {
			// Scramjet's client module updates document.cookie and acknowledges.
			// Never let a missing client acknowledgement block the response.
			await Promise.race([
				scramjet.dispatch(client, { scramjet$type: "cookie", cookie, url: finalUrl.href }),
				new Promise((resolve) => setTimeout(resolve, 250)),
			]);
		} catch {}
	}
}

async function fetchLiveBypass(event, ctx, auth) {
	const request = event.request;
	const client = await getClient(event);
	const headers = buildUpstreamHeaders(request, ctx);
	const method = request.method.toUpperCase();
	const init = {
		method,
		headers,
		credentials: "omit",
		mode: request.mode === "cors" ? "cors" : "same-origin",
		cache: "no-store",
		redirect: "manual",
	};
	if (method !== "GET" && method !== "HEAD" && request.body) {
		init.body = request.body;
		init.duplex = "half";
	}

	const response = await scramjet.client.fetch(ctx.target.href, init);
	const finalUrl = parseRawUrl(response.finalURL, ctx.target);
	await absorbResponseCookies(event, finalUrl, response.rawHeaders, client);

	const outHeaders = buildResponseHeaders(response.rawHeaders, { rewritten: false });
	if (response.status >= 300 && response.status < 400) {
		const location = outHeaders.get("location");
		if (location) {
			try {
				outHeaders.set("location", proxyUrlFor(new URL(location, finalUrl).href));
			} catch {}
		}
	}
	outHeaders.set("X-HyperJet-Path", auth ? "auth-live" : "live-bypass");

	return new Response(noBodyStatus(response.status) || method === "HEAD" ? null : response.body, {
		status: response.status,
		statusText: response.statusText || "",
		headers: outHeaders,
	});
}

async function fetchBinaryFast(event, ctx) {
	const request = event.request;
	const client = await getClient(event);
	const headers = buildUpstreamHeaders(request, ctx);

	const response = await scramjet.client.fetch(ctx.target.href, {
		method: request.method,
		headers,
		credentials: "omit",
		mode: request.mode === "cors" ? "cors" : "same-origin",
		cache: "default",
		redirect: "follow",
	});
	const finalUrl = parseRawUrl(response.finalURL, ctx.target);
	await absorbResponseCookies(event, finalUrl, response.rawHeaders, client);

	const outHeaders = buildResponseHeaders(response.rawHeaders, { rewritten: false });
	outHeaders.set("X-HyperJet-Path", "binary-fast");

	return new Response(noBodyStatus(response.status) ? null : response.body, {
		status: response.status,
		statusText: response.statusText || "",
		headers: outHeaders,
	});
}

async function rewriteInPage(payload) {
	const listed = await self.clients.matchAll({ type: "window", includeUncontrolled: false });
	// Only the HyperJet shell page hosts the worker pool. Proxied pages and
	// other tabs are ignored so they never add a timeout before the fallback.
	const clients = (listed || []).filter((client) => {
		try {
			const path = new URL(client.url).pathname;
			return path === "/" || path === "/index.html";
		} catch {
			return false;
		}
	});
	if (!clients.length) throw new Error("No HyperJet shell page is available for the rewriter pool");

	let lastError = null;
	for (const client of clients) {
		try {
			return await new Promise((resolve, reject) => {
				const channel = new MessageChannel();
				const timer = setTimeout(() => reject(new Error("Page rewriter pool timed out")), 15000);
				channel.port1.onmessage = (event) => {
					clearTimeout(timer);
					const data = event.data;
					if (!data || data.type !== "hyperjet:rewrite-result") {
						reject(new Error("Invalid reply from page rewriter pool"));
					} else if (data.ok) {
						resolve(data.result);
					} else {
						reject(new Error(data.error || "Page rewriter pool failed"));
					}
				};
				try {
					client.postMessage({ type: "hyperjet:rewrite", payload }, [channel.port2]);
				} catch (err) {
					clearTimeout(timer);
					reject(err);
				}
			});
		} catch (err) {
			lastError = err;
		}
	}
	throw lastError || new Error("Page rewriter pool did not respond");
}

async function fetchScriptWithWorker(event, ctx) {
	const request = event.request;
	const client = await getClient(event);
	const headers = buildUpstreamHeaders(request, ctx);

	const response = await scramjet.client.fetch(ctx.target.href, {
		method: "GET",
		headers,
		credentials: "omit",
		mode: "same-origin",
		cache: "default",
		redirect: "follow",
	});
	const finalUrl = parseRawUrl(response.finalURL, ctx.target);
	await absorbResponseCookies(event, finalUrl, response.rawHeaders, client);

	if (response.status !== 200 || !response.body) {
		const passthroughHeaders = buildResponseHeaders(response.rawHeaders, { rewritten: false });
		passthroughHeaders.set("X-HyperJet-Path", "script-passthrough");
		return new Response(noBodyStatus(response.status) ? null : response.body, {
			status: response.status,
			statusText: response.statusText || "",
			headers: passthroughHeaders,
		});
	}

	const bytes = await response.body.arrayBuffer();
	const rewriteStarted = performance.now();
	const rewritten = await rewriteInPage({
		bytes,
		url: finalUrl.href,
		meta: { origin: finalUrl.href, base: finalUrl.href },
		module: ctx.module,
		config: scramjet.config,
	});
	if (typeof rewritten !== "string" && !(rewritten instanceof ArrayBuffer)) {
		throw new Error("rewriter returned an unexpected type");
	}
	if (devChannel) {
		const decoder = new TextDecoder();
		const preview = (text) => text.slice(0, 7000);
		devEmit({
			type: "rewrite",
			ts: Date.now(),
			url: finalUrl.href,
			host: finalUrl.host,
			ms: Math.round(performance.now() - rewriteStarted),
			bytes: bytes.byteLength,
			raw: preview(decoder.decode(bytes.slice(0, 7000))),
			rewritten: preview(typeof rewritten === "string" ? rewritten : decoder.decode(new Uint8Array(rewritten).slice(0, 7000))),
		});
	}

	const outHeaders = buildResponseHeaders(response.rawHeaders, { rewritten: true });
	if (!outHeaders.has("content-type")) outHeaders.set("content-type", "application/javascript; charset=utf-8");
	outHeaders.set("X-HyperJet-Path", "worker-rewrite");

	return new Response(rewritten, {
		status: 200,
		statusText: response.statusText || "OK",
		headers: outHeaders,
	});
}
