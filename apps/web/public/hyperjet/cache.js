"use strict";

/**
 * Persistent edge cache for rewritten scripts and static media.
 *
 * - Cache API stores the Response bodies.
 * - IndexedDB (`hyperjet-edge`) stores metadata for LRU pruning and stats.
 * Both live in the service worker's origin storage and survive reloads.
 */
(() => {
	const DB_NAME = "hyperjet-edge";
	const DB_VERSION = 1;
	const STORE = "entries";
	const PRUNE_EVERY_WRITES = 32;

	let dbPromise = null;

	function openDb() {
		if (!dbPromise) {
			dbPromise = new Promise((resolve, reject) => {
				const request = indexedDB.open(DB_NAME, DB_VERSION);
				request.onupgradeneeded = () => {
					const db = request.result;
					if (!db.objectStoreNames.contains(STORE)) {
						const store = db.createObjectStore(STORE, { keyPath: "key" });
						store.createIndex("lastHit", "lastHit");
					}
				};
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
				request.onblocked = () => reject(new Error("IndexedDB open is blocked"));
			});
			dbPromise.catch(() => {
				dbPromise = null;
			});
		}
		return dbPromise;
	}

	/** Run one request against the metadata store and resolve with its result. */
	async function storeRequest(mode, operation) {
		const db = await openDb();
		return new Promise((resolve, reject) => {
			let request;
			const tx = db.transaction(STORE, mode);
			tx.oncomplete = () => resolve(request ? request.result : undefined);
			tx.onerror = () => reject(tx.error || request?.error || new Error("IndexedDB error"));
			tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
			try {
				request = operation(tx.objectStore(STORE));
			} catch (err) {
				try {
					tx.abort();
				} catch {}
				reject(err);
			}
		});
	}

	function parseCacheControl(value) {
		const directives = {};
		for (const part of String(value || "").split(",")) {
			const trimmed = part.trim();
			if (!trimmed) continue;
			const eq = trimmed.indexOf("=");
			const key = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
			const raw = eq === -1 ? true : trimmed.slice(eq + 1).trim().replace(/^"|"$/g, "");
			directives[key] = raw;
		}
		return directives;
	}

	/**
	 * Heuristic for fingerprinted build artifacts: a path segment (minus file
	 * extension) has a 7+ character token containing both a letter and a digit.
	 * Matches main.4f3a2b1c.js, chunk-BX3k9aQ.js, assets/4f3a2b1c/app.js, etc.
	 */
	function looksFingerprinted(url) {
		try {
			const pathname = new URL(url).pathname;
			for (const part of pathname.split("/").filter(Boolean)) {
				const withoutExt = part.replace(/\.[a-z0-9]+$/i, "");
				for (const token of withoutExt.split(/[._-]+/)) {
					if (token.length >= 7 && /[a-z]/i.test(token) && /\d/.test(token)) return true;
				}
			}
		} catch {}
		return false;
	}

	class HyperJetEdgeCache {
		constructor(options = {}) {
			const cfg = Object.assign({}, self.HYPERJET_CONFIG?.cache || {}, options);
			this.cacheName = cfg.name || "hyperjet-edge-v1";
			this.maxEntries = Math.max(1, Number(cfg.maxEntries) || 2500);
			this.maxBytes = Math.max(1024 * 1024, Number(cfg.maxBytes) || 256 * 1024 * 1024);
			this.maxObjectBytes = Math.max(1024, Number(cfg.maxObjectBytes) || 32 * 1024 * 1024);
			this.minMaxAgeSeconds = Math.max(0, Number(cfg.minMaxAgeSeconds) || 86400);
			this.cachePromise = caches.open(this.cacheName);
			this.inflight = new Map();
			this.writesSincePrune = 0;
			this.prunePromise = null;
		}

		static looksFingerprinted(url) {
			return looksFingerprinted(url);
		}

		async stats() {
			const entries = (await storeRequest("readonly", (store) => store.getAll())) || [];
			return {
				cacheName: this.cacheName,
				entries: entries.length,
				bytes: entries.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0),
				maxEntries: this.maxEntries,
				maxBytes: this.maxBytes,
			};
		}

		isCacheable(response, plan) {
			if (response.status !== 200) return false;
			if (response.type === "opaque" || response.type === "error") return false;
			if (response.headers.has("set-cookie")) return false;
			const vary = response.headers.get("vary");
			if (vary && vary.trim() === "*") return false;

			const length = Number(response.headers.get("content-length") || 0);
			if (Number.isFinite(length) && length > this.maxObjectBytes) return false;

			const cc = parseCacheControl(response.headers.get("cache-control"));
			if ("no-store" in cc || "private" in cc || "no-cache" in cc) return false;
			const immutable = "immutable" in cc;
			const maxAge = Math.max(Number(cc["s-maxage"]) || 0, Number(cc["max-age"]) || 0);

			if (plan.kind === "script") {
				// Rewritten scripts are only cached when they are immutable build
				// artifacts. Mutable entry scripts must never be pinned locally.
				return plan.fingerprinted && (immutable || maxAge >= this.minMaxAgeSeconds);
			}
			return immutable || maxAge >= this.minMaxAgeSeconds || plan.fingerprinted;
		}

		async match(event, plan) {
			if (plan.bypassLookup) return null;
			const cache = await this.cachePromise;
			const hit = await cache.match(plan.key, { ignoreVary: true });
			if (!hit) return null;

			event.waitUntil(
				this.touch(plan.key).catch((err) => {
					console.debug("[hyperjet] cache touch failed:", err?.message || err);
				})
			);
			const headers = new Headers(hit.headers);
			headers.set("X-HyperJet-Cache", "HIT");
			return new Response(hit.body, {
				status: hit.status,
				statusText: hit.statusText,
				headers,
			});
		}

		async touch(key) {
			const entry = await storeRequest("readonly", (store) => store.get(key));
			const now = Date.now();
			const next = entry || { key, url: key, kind: "unknown", size: 0, cachedAt: now, hits: 0 };
			next.lastHit = now;
			next.hits = (Number(next.hits) || 0) + 1;
			await storeRequest("readwrite", (store) => store.put(next));
		}

		/**
		 * Deduplicate concurrent requests for the same key and store cacheable
		 * responses. `produce` returns a fresh Response; the returned Response is
		 * always a clone so the body can stream without buffering.
		 */
		async fetchAndCache(event, plan, produce) {
			const hit = await this.match(event, plan);
			if (hit) return hit;

			let pending = this.inflight.get(plan.key);
			if (!pending) {
				pending = (async () => {
					const response = await produce();
					if (this.isCacheable(response, plan)) {
						const copy = response.clone();
						const headers = new Headers(copy.headers);
						// Never let Vary or Set-Cookie affect edge-cache matching.
						headers.delete("vary");
						headers.delete("set-cookie");
						const toStore = new Response(copy.body, {
							status: copy.status,
							statusText: copy.statusText,
							headers,
						});
						event.waitUntil(
							this.put(plan.key, toStore, plan).catch((err) => {
								console.warn("[hyperjet] cache store failed:", plan.key, err?.message || err);
							})
						);
					}
					return response;
				})().finally(() => {
					if (this.inflight.get(plan.key) === pending) this.inflight.delete(plan.key);
				});
				this.inflight.set(plan.key, pending);
			}

			const shared = await pending;
			return shared.clone();
		}

		async put(key, response, plan) {
			const cache = await this.cachePromise;
			try {
				await cache.put(key, response);
			} catch (err) {
				await cache.delete(key).catch(() => {});
				throw err;
			}

			const now = Date.now();
			const length = Number(response.headers.get("content-length") || 0);
			const entry = {
				key,
				url: plan.targetUrl || key,
				kind: plan.kind,
				size: Number.isFinite(length) && length > 0 ? length : 4096,
				cachedAt: now,
				lastHit: now,
				hits: 0,
			};
			try {
				await storeRequest("readwrite", (store) => store.put(entry));
			} catch (err) {
				await cache.delete(key).catch(() => {});
				throw err;
			}

			this.writesSincePrune++;
			if (this.writesSincePrune >= PRUNE_EVERY_WRITES) {
				this.writesSincePrune = 0;
				await this.prune().catch((err) => {
					console.debug("[hyperjet] cache prune failed:", err?.message || err);
				});
			}
		}

		async prune() {
			if (this.prunePromise) return this.prunePromise;
			this.prunePromise = (async () => {
				const cache = await this.cachePromise;
				const entries = (await storeRequest("readonly", (store) => store.getAll())) || [];
				let bytes = entries.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
				if (entries.length <= this.maxEntries && bytes <= this.maxBytes) return;

				entries.sort((a, b) => (a.lastHit || a.cachedAt || 0) - (b.lastHit || b.cachedAt || 0));
				while (entries.length > 0 && (entries.length > this.maxEntries || bytes > this.maxBytes)) {
					const oldest = entries.shift();
					await cache.delete(oldest.key).catch(() => {});
					await storeRequest("readwrite", (store) => store.delete(oldest.key)).catch(() => {});
					bytes -= Number(oldest.size) || 0;
				}
			})().finally(() => {
				this.prunePromise = null;
			});
			return this.prunePromise;
		}

		async clear() {
			const cache = await this.cachePromise;
			const keys = await cache.keys();
			await Promise.all(keys.map((request) => cache.delete(request)));
			await storeRequest("readwrite", (store) => store.clear());
		}
	}

	self.HyperJetEdgeCache = HyperJetEdgeCache;
})();
