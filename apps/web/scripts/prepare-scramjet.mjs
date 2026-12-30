// Copies the pinned Scramjet 1.1.0 browser bundle into public/scram and adds one
// export hook used by HyperJet's dedicated rewriter workers.
//
// The upstream bundle is minified, so the patch is deliberately tiny and
// validated: it exposes the internal Webpack require function as
// globalThis.$hyperjetRequire. The pinned bundle is checked with exact module
// markers; if a future Scramjet upgrade changes them, this script fails loudly.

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

// The source map is not patched, so drop the reference to avoid a 404 and a
// misleading map. The original map is still available in node_modules.
source = source.replace(/\n\/\/# sourceMappingURL=scramjet\.all\.js\.map\s*$/, "\n");

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "scramjet.all.js"), source);
await writeFile(join(outDir, ".gitkeep"), "");
await copyFile(join(distDir, "scramjet.wasm.wasm"), join(outDir, "scramjet.wasm.wasm"));
await copyFile(join(distDir, "scramjet.sync.js"), join(outDir, "scramjet.sync.js"));

console.log("[hyperjet] prepared Scramjet 1.1.0 bundle in public/scram");
