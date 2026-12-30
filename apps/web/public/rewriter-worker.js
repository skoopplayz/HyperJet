"use strict";

// Dedicated worker that runs Scramjet's real Wasm JS rewriter off the service
// worker thread. public/scram/scramjet.all.js is prepared by
// scripts/prepare-scramjet.mjs and exposes the bundle's internal modules via
// globalThis.$hyperjetRequire. Module ids are pinned to Scramjet 1.1.0:
//   37   -> shared config / flags / codec helpers
//   1478 -> rewriteJs (source map injection, error tolerance, Wasm calls)
//   1561 -> Wasm loader and rewriter instance pool

importScripts("/scram/scramjet.all.js");

if (typeof globalThis.$hyperjetRequire !== "function") {
	throw new Error("HyperJet: patched Scramjet bundle is missing $hyperjetRequire");
}

const core = globalThis.$hyperjetRequire(37);
const jsRewriter = globalThis.$hyperjetRequire(1478);
const wasm = globalThis.$hyperjetRequire(1561);

let initialized = false;

async function ensureReady(config) {
	if (initialized) return;
	core.Nk(config);
	core.Ec();
	await wasm.n$();
	initialized = true;
}

// The pool owns the shared busy counters: it increments a slot before posting
// and decrements it when the reply arrives, so this worker never touches the
// SharedArrayBuffer. The SAB passed in the message keeps the shared view alive
// for the service worker's Atomics scheduler.
self.onmessage = async (event) => {
	const data = event.data || {};
	const { id, config, bytes, url } = data;

	try {
		await ensureReady(config);
		const meta = {
			origin: new URL(data.meta.origin),
			base: new URL(data.meta.base),
		};
		const input = new Uint8Array(bytes);
		const output = jsRewriter.o(input, url, meta, !!data.module);
		const transfer = [];
		let js = output;
		if (output instanceof Uint8Array) {
			// Transfer only the bytes that belong to this view.
			js =
				output.byteOffset === 0 && output.byteLength === output.buffer.byteLength
					? output.buffer
					: output.slice().buffer;
			transfer.push(js);
		}
		self.postMessage({ id, js }, transfer);
	} catch (err) {
		self.postMessage({ id, error: err?.message || String(err) });
	}
};
