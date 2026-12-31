// Copies the pinned Scramjet 1.1.0 browser bundle into public/scram and adds one
// export hook used by HyperJet's dedicated rewriter workers.
//
// The upstream bundle is minified, so the patch is deliberately tiny and
// validated: it exposes the internal Webpack require function as
// globalThis.$hyperjetRequire. The pinned bundle is checked with exact module
// markers; if a future Scramjet upgrade changes them, this script fails loudly.
//
// It also patches the pinned EpoxyTransport 3.0.2 bundle so its request()
// accepts both plain-object headers (from Scramjet/bare-mux) and iterable
// Headers, and returns response headers as a plain map that Scramjet 1.1.0
// can read. Both patches emit a clear error if the pinned file layout changes.

import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, "..");
const outDir = join(webRoot, "public", "scram");

const scramjetPathCjs = require.resolve("@mercuryworkshop/scramjet/path");
const distDir = join(dirname(scramjetPathCjs), "..", "dist");
const bundlePath = join(distDir, "scramjet.all.js");

const MARKER = "globalThis.$scramjetRequire=function(e){return r(409)(e)},";
const PATCH = "globalThis.$hyperjetRequire=function(e){return r(e)}," + MARKER;
const REQUIRED_MODULES = [
	["config", "37:function(e,t,r){"],
	["rewrite-js", "1478:function(e,t,r){"],
	["wasm", "1561:function(e,t,r){"],
];

let source = await readFile(bundlePath, "utf8");

for (const [name, marker] of REQUIRED_MODULES) {
	if (!source.includes(marker)) {
		throw new Error(
			`Scramjet bundle format changed: module ${name} (${marker}) was not found. ` +
				"Update scripts/prepare-scramjet.mjs and public/rewriter-worker.js together."
		);
	}
}

if (!source.includes("globalThis.$hyperjetRequire")) {
	const matches = source.split(MARKER).length - 1;
	if (matches !== 1) {
		throw new Error(`Expected exactly one Scramjet require marker, found ${matches}.`);
	}
	source = source.replace(MARKER, PATCH);
}

// Auth/OAuth fixes for the pinned Scramjet 1.1.0 bundle:
// 1. COEP is credentialless (not require-corp) on proxy responses so auth,
//    login, and CAPTCHA/Turnstile iframes are not blocked.
// 2. COOP is same-origin so the shell and proxied popups keep SharedArrayBuffer
//    isolation; proxied popup pages stay same-origin and keep window.opener.
// 3. The YouTube Referer/Origin exception still applies to GET/HEAD only;
//    login/auth POSTs get the target-site Origin instead of the proxy origin.
const authPatches = [
	[
		"error COEP header",
		'crossOriginIsolated&&(r["Cross-Origin-Embedder-Policy"]="require-corp")',
		'crossOriginIsolated&&(r["Cross-Origin-Embedder-Policy"]="credentialless")',
		1,
	],
	[
		"proxy COEP/COOP headers",
		'crossOriginIsolated&&["document","iframe","worker","sharedworker","style","script"].includes(n)&&(v["Cross-Origin-Embedder-Policy"]="require-corp",v["Cross-Origin-Opener-Policy"]="same-origin")',
		'crossOriginIsolated&&["document","iframe","worker","sharedworker","style","script"].includes(n)&&(v["Cross-Origin-Embedder-Policy"]="credentialless",v["Cross-Origin-Opener-Policy"]="same-origin")',
		1,
	],
	[
		"blob/data COEP/COOP headers",
		'crossOriginIsolated&&(i["Cross-Origin-Opener-Policy"]="same-origin",i["Cross-Origin-Embedder-Policy"]="require-corp")',
		'crossOriginIsolated&&(i["Cross-Origin-Opener-Policy"]="same-origin",i["Cross-Origin-Embedder-Policy"]="credentialless")',
		1,
	],
	[
		"YouTube auth Origin/Referer exception",
		'if(t&&new URL(t.url).pathname.startsWith(c.$W.prefix)){let e=new URL((0,s.v2)(t.url));e.toString().includes("youtube.com")||(m.set("Referer",e.href),m.set("Origin",e.origin))}',
		'if(t&&new URL(t.url).pathname.startsWith(c.$W.prefix)){let u=new URL((0,s.v2)(t.url));(!u.toString().includes("youtube.com")||!["GET","HEAD"].includes((e.method||"GET").toUpperCase()))&&(m.set("Referer",u.href),m.set("Origin",u.origin))}',
		1,
	],
];
for (const [name, marker, replacement, expected] of authPatches) {
	const matches = source.split(marker).length - 1;
	if (source.includes(replacement)) continue;
	if (matches !== expected) {
		throw new Error(
			`Scramjet bundle format changed: expected ${expected} ${name} marker(s), found ${matches}. ` +
				"Update scripts/prepare-scramjet.mjs for the installed scramjet version."
		);
	}
	source = source.split(marker).join(replacement);
}

// The source map is not patched, so drop the reference to avoid a 404 and a
// misleading map. The original map is still available in node_modules.
source = source.replace(/\n\/\/# sourceMappingURL=scramjet\.all\.js\.map\s*$/, "\n");

// Chromium before M161 crashes the renderer with a View Transitions CHECK in
// framed pages (crbug.com/588541111), which YouTube triggers on watch pages.
// Skip every view transition at once. The update callback still runs, so the
// page renders without the animation. Safe on Chrome 161+, where the API is
// already fixed.
const VIEW_TRANSITION_WORKAROUND = `
;(function () {
	try {
		var proto = typeof Document !== "undefined" && Document.prototype;
		if (!proto || typeof proto.startViewTransition !== "function") return;
		var original = proto.startViewTransition;
		proto.startViewTransition = function startViewTransition() {
			var transition = original.apply(this, arguments);
			try { transition.skipTransition(); } catch (e) {}
			return transition;
		};
	} catch (e) {}
})();
`;
if (!source.includes("startViewTransition")) source += VIEW_TRANSITION_WORKAROUND;

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "scramjet.all.js"), source);
await writeFile(join(outDir, ".gitkeep"), "");
await copyFile(join(distDir, "scramjet.wasm.wasm"), join(outDir, "scramjet.wasm.wasm"));
await copyFile(join(distDir, "scramjet.sync.js"), join(outDir, "scramjet.sync.js"));

console.log("[hyperjet] prepared Scramjet 1.1.0 bundle in public/scram");

// EpoxyTransport 3.0.2 iterates `headers` directly in request(), but Scramjet
// 1.1.0 and bare-mux 2.1.9 pass a plain object across the worker boundary.
// Normalize Headers, entry arrays, and plain objects to the same entry list.
const epoxyPathCjs = require.resolve("@mercuryworkshop/epoxy-transport");
const epoxyBundlePath = join(dirname(epoxyPathCjs), "index.mjs");
let epoxySource = await readFile(epoxyBundlePath, "utf8");
const epoxyPatchedMarker = "const headerEntries = typeof Headers";
if (!epoxySource.includes(epoxyPatchedMarker)) {
	const epoxyMarker = "      let headersObj = {};\n      for (let [key, value] of headers) {";
	const epoxyReplacement =
		"      let headersObj = {};\n" +
		"      const headerEntries = typeof Headers === \"function\" && headers instanceof Headers\n" +
		"        ? headers\n" +
		"        : Array.isArray(headers)\n" +
		"          ? headers\n" +
		"          : typeof headers?.entries === \"function\"\n" +
		"            ? headers.entries()\n" +
		"            : Object.entries(headers || {});\n" +
		"      for (let [key, value] of headerEntries) {";
	const matches = epoxySource.split(epoxyMarker).length - 1;
	if (matches !== 1) {
		throw new Error(
			`EpoxyTransport bundle format changed: expected one request() header loop marker, found ${matches}. ` +
				"Update scripts/prepare-scramjet.mjs for the installed epoxy-transport version."
		);
	}
	epoxySource = epoxySource.replace(epoxyMarker, epoxyReplacement);
	await writeFile(epoxyBundlePath, epoxySource);
}

// Scramjet 1.1.0 reads response.rawHeaders as a plain object keyed by header
// name. EpoxyTransport 3.0.2 returns an array of [key, value] pairs, which
// turns into numeric keys inside Scramjet's header filter. Keep duplicate
// values as arrays so Set-Cookie handling still works.
if (!epoxySource.includes("const responseHeaders = {};")) {
	const epoxyResponseMarker =
		"      let headersEntries = [];\n" +
		"      for (let [key, value] of Object.entries(res.rawHeaders)) {\n" +
		"        if (Array.isArray(value)) {\n" +
		"          for (let v of value) {\n" +
		"            headersEntries.push([key, v]);\n" +
		"          }\n" +
		"        } else {\n" +
		"          headersEntries.push([key, value]);\n" +
		"        }\n" +
		"      }\n" +
		"      return {\n" +
		"        body: res.body,\n" +
		"        headers: headersEntries,\n" +
		"        status: res.status,\n" +
		"        statusText: res.statusText\n" +
		"      };";
	const epoxyResponseReplacement =
		"      const responseHeaders = {};\n" +
		"      for (let [key, value] of Object.entries(res.rawHeaders)) {\n" +
		"        responseHeaders[key] = value;\n" +
		"      }\n" +
		"      return {\n" +
		"        body: res.body,\n" +
		"        headers: responseHeaders,\n" +
		"        status: res.status,\n" +
		"        statusText: res.statusText\n" +
		"      };";
	const matches = epoxySource.split(epoxyResponseMarker).length - 1;
	if (matches !== 1) {
		throw new Error(
			`EpoxyTransport bundle format changed: expected one request() response header marker, found ${matches}. ` +
				"Update scripts/prepare-scramjet.mjs for the installed epoxy-transport version."
		);
	}
	epoxySource = epoxySource.replace(epoxyResponseMarker, epoxyResponseReplacement);
	await writeFile(epoxyBundlePath, epoxySource);
}
// EpoxyTransport 3.0.2 connect() has the same header-loop mismatch as
// request(): bare-mux 2.1.9 passes WebSocket request headers as a plain object,
// which is not iterable. The resulting TypeError is swallowed by the bare-mux
// worker, so WebSockets stay in CONNECTING forever. Normalize them here too.
const epoxyConnectMarker = "const wsHeaderEntries = typeof Headers";
if (!epoxySource.includes(epoxyConnectMarker)) {
	const connectHeaderMarker =
		"    let headersObj = {};\n" +
		"    for (let [key, value] of requestHeaders) {";
	const connectHeaderReplacement =
		"    let headersObj = {};\n" +
		"    const wsHeaderEntries = typeof Headers === \"function\" && requestHeaders instanceof Headers\n" +
		"      ? requestHeaders\n" +
		"      : Array.isArray(requestHeaders)\n" +
		"        ? requestHeaders\n" +
		"        : typeof requestHeaders?.entries === \"function\"\n" +
		"          ? requestHeaders.entries()\n" +
		"          : Object.entries(requestHeaders || {});\n" +
		"    for (let [key, value] of wsHeaderEntries) {";
	const connectMatches = epoxySource.split(connectHeaderMarker).length - 1;
	if (connectMatches !== 1) {
		throw new Error(
			`EpoxyTransport bundle format changed: expected one connect() header loop marker, found ${connectMatches}. ` +
				"Update scripts/prepare-scramjet.mjs for the installed epoxy-transport version."
		);
	}
	epoxySource = epoxySource.replace(connectHeaderMarker, connectHeaderReplacement);
	await writeFile(epoxyBundlePath, epoxySource);
}

console.log("[hyperjet] patched EpoxyTransport header normalization");
