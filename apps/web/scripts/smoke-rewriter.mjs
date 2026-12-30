// Local smoke test for the worker rewriter hook. Runs the patched bundle in a
// Node VM with minimal browser stubs and rewrites one small module.
// Usage: node scripts/smoke-rewriter.mjs
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = await readFile(join(root, "public/scram/scramjet.all.js"), "utf8");
const wasm = await readFile(join(root, "public/scram/scramjet.wasm.wasm"));
const wasmBase64 = wasm.toString("base64");

const sandbox = {
	console,
	TextDecoder,
	TextEncoder,
	WebAssembly,
	URL,
	URLSearchParams,
	Headers,
	Request,
	Response,
	performance,
	crypto: globalThis.crypto,
	setTimeout,
	clearTimeout,
	atob,
	btoa,
	navigator: { userAgent: "node-smoke" },
	location: new URL("https://hyperjet.test/scram/scramjet.all.js"),
	document: {
		currentScript: null,
		createElement: () => ({ style: {}, setAttribute() {} }),
		head: { appendChild() {} },
	},
	fetch: async () => {
		throw new Error("network disabled in smoke test");
	},
	WASM: wasmBase64,
};
sandbox.window = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(bundle, sandbox, { filename: "scramjet.all.js" });

if (typeof sandbox.$hyperjetRequire !== "function") throw new Error("missing $hyperjetRequire");
const core = sandbox.$hyperjetRequire(37);
const jsRewriter = sandbox.$hyperjetRequire(1478);
if (typeof core.Nk !== "function" || typeof core.Ec !== "function") {
	throw new Error("config module exports changed");
}
if (typeof jsRewriter.o !== "function") throw new Error("rewrite-js module export changed");

const config = {
	prefix: "/scramjet/",
	globals: {
		wrapfn: "$scramjet$wrap",
		wrappropertybase: "$scramjet__",
		wrappropertyfn: "$scramjet$prop",
		cleanrestfn: "$scramjet$clean",
		importfn: "$scramjet$import",
		rewritefn: "$scramjet$rewrite",
		metafn: "$scramjet$meta",
		setrealmfn: "$scramjet$setrealm",
		pushsourcemapfn: "$scramjet$pushsourcemap",
		trysetfn: "$scramjet$tryset",
		templocid: "$scramjet$temploc",
		tempunusedid: "$scramjet$tempunused",
	},
	files: {
		wasm: "/scram/scramjet.wasm.wasm",
		all: "/scram/scramjet.all.js",
		sync: "/scram/scramjet.sync.js",
	},
	flags: {
		serviceworkers: false,
		syncxhr: false,
		strictRewrites: true,
		rewriterLogs: false,
		captureErrors: true,
		cleanErrors: false,
		scramitize: false,
		sourcemaps: false,
		destructureRewrites: false,
		interceptDownloads: false,
		allowInvalidJs: true,
		allowFailedIntercepts: true,
	},
	siteFlags: {},
	codec: {
		encode: "function (url) { if (!url) return url; return encodeURIComponent(url); }",
		decode: "function (url) { if (!url) return url; return decodeURIComponent(url); }",
	},
};

core.Nk(config);
core.Ec();
// P_ is a live export that only becomes a function after loadCodecs().
if (typeof core.P_ !== "function") throw new Error("codec decoder export changed");
const meta = {
	origin: new URL("https://example.com/assets/app.4f3a2b1c.js"),
	base: new URL("https://example.com/assets/app.4f3a2b1c.js"),
};
const input = new TextEncoder().encode(
	"export async function load(){ const res = await fetch('https://example.com/api/data.json'); return res.json(); }\nconsole.log(location.href);\n"
);
const output = jsRewriter.o(input, meta.origin.href, meta, true);
const text = typeof output === "string" ? output : new TextDecoder().decode(output);
if (!text.includes("$scramjet$wrap(location)")) {
	throw new Error("rewritten JS does not contain the Scramjet location wrapper");
}
if (text === new TextDecoder().decode(input)) throw new Error("rewriter returned the input unchanged");
// The worker transfers a typed array's underlying buffer. Confirm the return
// type is what public/rewriter-worker.js expects.
if (!(typeof output === "string" || ArrayBuffer.isView(output))) {
	throw new Error("unexpected rewriter output type: " + Object.prototype.toString.call(output));
}
if (core.P_(encodeURIComponent("https://example.com/a?b=1")) !== "https://example.com/a?b=1") {
	throw new Error("codec decoder check failed");
}
console.log("[smoke] rewriter OK; output bytes:", text.length);
console.log(text.slice(0, 180).replace(/\n/g, "\\n"));
