// HyperJet runtime configuration. Loaded by the page, the service worker, and
// the prefetch helper. See config/frontend.schema.json for the documented shape.
self.HYPERJET_CONFIG = Object.freeze({
	version: 1,
	proxy: {
		prefix: "/scramjet/",
		wispUrl: "/wisp/",
		transportUrl: "/epoxy/index.mjs?v=3",
		serviceWorkerUrl: "/sw.js",
		searchTemplate: "https://duckduckgo.com/?q=%s",
		files: {
			wasm: "/scram/scramjet.wasm.wasm",
			all: "/scram/scramjet.all.js",
			sync: "/scram/scramjet.sync.js",
		},
	},
	features: {
		binaryFastPath: true,
		edgeCache: true,
		workerRewrites: true,
		rewriteWorkers: 3,
		workerUrl: "/rewriter-worker.js",
		hoverPrefetch: true,
		hoverPrefetchDelayMs: 60,
	},
	cache: {
		name: "hyperjet-edge-v1",
		maxEntries: 2500,
		maxBytes: 268435456,
		maxObjectBytes: 33554432,
		minMaxAgeSeconds: 86400,
	},
	compatibility: {
		enabled: true,
		url: "/compat/",
		label: "Compatibility Mode",
		hint: "Requires the optional compatibility profile (Neko over the same SOCKS5 egress).",
	},
	bookmarks: [
		{ label: "Example", url: "https://example.com/" },
		{ label: "Wikipedia", url: "https://en.wikipedia.org/" },
		{ label: "Hacker News", url: "https://news.ycombinator.com/" },
	],
});
