"use strict";

// The HyperJet page hosts the dedicated rewriter workers. Chromium does not
// expose `Worker` inside ServiceWorkerGlobalScope, so sw.js asks a controlled
// shell page to run each rewrite in this pool over a MessageChannel.

(() => {
	const CFG = self.HYPERJET_CONFIG;
	let pool = null;
	let initError = null;

	if (CFG?.features?.workerRewrites) {
		try {
			if (typeof Worker !== "function") throw new Error("This browser does not expose Web Workers to this page.");
			if (typeof HyperJetRewritePool !== "function") throw new Error("The rewriter pool script did not load.");
			pool = new HyperJetRewritePool({
				size: CFG.features.rewriteWorkers,
				workerUrl: CFG.features.workerUrl || "/rewriter-worker.js",
			});
		} catch (err) {
			initError = err?.message || String(err);
			console.warn("[hyperjet] worker rewrite pool unavailable, using stock rewriter:", initError);
		}
	}

	if (!navigator.serviceWorker) return;

	navigator.serviceWorker.addEventListener("message", (event) => {
		const data = event.data;
		if (!data || data.type !== "hyperjet:rewrite" || !event.ports || !event.ports[0]) return;
		const port = event.ports[0];
		if (!pool) {
			port.postMessage({
				type: "hyperjet:rewrite-result",
				ok: false,
				error: initError || "Worker rewrites are disabled in config.js",
			});
			return;
		}
		Promise.resolve()
			.then(() => pool.rewrite(data.payload))
			.then(
				(result) => port.postMessage({ type: "hyperjet:rewrite-result", ok: true, result }),
				(err) =>
					port.postMessage({
						type: "hyperjet:rewrite-result",
						ok: false,
						error: err?.message || String(err),
					})
			);
	});
})();
