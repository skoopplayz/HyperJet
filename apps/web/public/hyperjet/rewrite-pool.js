"use strict";

/**
 * Pool of dedicated workers that run Scramjet's Wasm JS rewriter.
 *
 * The pool lives in the HyperJet shell page (Chromium does not expose Worker
 * inside ServiceWorkerGlobalScope). With COOP/COEP headers the page has
 * crossOriginIsolated=true and allocates a small SharedArrayBuffer: each worker
 * owns an Int32 slot holding its in-flight job count. The page picks the
 * least-loaded slot with Atomics and the worker updates it when a job finishes.
 * When SharedArrayBuffer is unavailable, the same scheduling uses ordinary
 * counters.
 */
(() => {
	class HyperJetRewritePool {
		constructor({ size = 3, workerUrl = "/rewriter-worker.js" } = {}) {
			this.size = Math.min(6, Math.max(1, Number(size) || 1));
			this.workerUrl = workerUrl;
			this.jobs = new Map();
			this.nextId = 1;
			this.workers = [];
			this.disposed = false;
			this.configKey = null;
			this.shared = this.createShared();
			for (let index = 0; index < this.size; index++) this.spawn(index);
		}

		createShared() {
			try {
				if (typeof SharedArrayBuffer !== "function") return null;
				// One busy counter per worker plus one completed-job counter.
				return new Int32Array(new SharedArrayBuffer((this.size + 1) * 4));
			} catch {
				return null;
			}
		}

		spawn(index) {
			const worker = new Worker(this.workerUrl);
			const slot = { worker, index, busy: 0, dead: false };
			this.workers[index] = slot;
			worker.onmessage = (event) => this.onMessage(slot, event.data);
			worker.onerror = (event) => {
				this.failSlot(slot, new Error(event.message || "Rewriter worker crashed"));
			};
			worker.onmessageerror = () => {
				this.failSlot(slot, new Error("Rewriter worker sent an unreadable message"));
			};
			return slot;
		}

		failSlot(slot, error) {
			if (slot.dead) return;
			slot.dead = true;
			try {
				slot.worker.terminate();
			} catch {}
			for (const [id, job] of [...this.jobs]) {
				if (job.workerIndex === slot.index) {
					this.jobs.delete(id);
					job.reject(error);
				}
			}
			if (this.shared) Atomics.store(this.shared, slot.index, 0);
			if (!this.disposed) this.spawn(slot.index);
		}

		onMessage(slot, data) {
			const job = this.jobs.get(data.id);
			if (!job) return;
			this.jobs.delete(data.id);
			if (this.shared) {
				Atomics.sub(this.shared, slot.index, 1);
				Atomics.add(this.shared, this.size, 1);
			} else {
				slot.busy = Math.max(0, slot.busy - 1);
			}
			if (data.error) job.reject(new Error(data.error));
			else job.resolve(data.js);
		}

		selectSlot() {
			let best = null;
			let bestLoad = Infinity;
			for (const slot of this.workers) {
				if (!slot || slot.dead) continue;
				const load = this.shared ? Atomics.load(this.shared, slot.index) : slot.busy;
				if (load < bestLoad) {
					best = slot;
					bestLoad = load;
				}
			}
			if (!best) throw new Error("No rewriter worker is available");
			if (this.shared) Atomics.add(this.shared, best.index, 1);
			else best.busy++;
			return best;
		}

		releaseSlot(slot) {
			if (this.shared) Atomics.sub(this.shared, slot.index, 1);
			else slot.busy = Math.max(0, slot.busy - 1);
		}

		reset() {
			for (const [id, job] of [...this.jobs]) {
				this.jobs.delete(id);
				job.reject(new Error("Rewriter pool was reset after a config change"));
			}
			for (const slot of this.workers) {
				if (!slot) continue;
				slot.dead = true;
				try {
					slot.worker.terminate();
				} catch {}
			}
			this.workers = [];
			this.shared = this.createShared();
			for (let index = 0; index < this.size; index++) this.spawn(index);
			this.configKey = null;
		}

		/**
		 * Rewrite one JS bundle in a worker.
		 * @param {{bytes: ArrayBuffer, url: string, meta: {origin: string, base: string}, module: boolean, config: object}} payload
		 * @returns {Promise<string | ArrayBuffer>}
		 */
		rewrite(payload) {
			if (this.disposed) return Promise.reject(new Error("Rewriter pool is disposed"));
			const config = payload.config || {};
			// Workers initialize their Wasm/config once. When the Scramjet config
			// changes, replace the workers so no rewriter keeps an old closure.
			const configKey = JSON.stringify({
				prefix: config.prefix,
				flags: config.flags,
				siteFlags: config.siteFlags,
				files: config.files,
				codec: config.codec,
			});
			if (this.configKey !== null && this.configKey !== configKey) this.reset();
			this.configKey = configKey;

			let slot;
			try {
				slot = this.selectSlot();
			} catch (err) {
				return Promise.reject(err);
			}
			const id = this.nextId++;
			return new Promise((resolve, reject) => {
				this.jobs.set(id, { resolve, reject, workerIndex: slot.index });
				try {
					const transfer = payload.bytes instanceof ArrayBuffer ? [payload.bytes] : [];
					slot.worker.postMessage(
						{
							id,
							slot: slot.index,
							shared: this.shared ? this.shared.buffer : null,
							config,
							bytes: payload.bytes,
							url: payload.url,
							meta: payload.meta,
							module: !!payload.module,
						},
						transfer
					);
				} catch (err) {
					this.jobs.delete(id);
					this.releaseSlot(slot);
					reject(err);
				}
			});
		}

		dispose() {
			this.disposed = true;
			for (const [, job] of this.jobs) job.reject(new Error("Rewriter pool disposed"));
			this.jobs.clear();
			for (const slot of this.workers) {
				if (!slot) continue;
				slot.dead = true;
				try {
					slot.worker.terminate();
				} catch {}
			}
			this.workers = [];
		}
	}

	self.HyperJetRewritePool = HyperJetRewritePool;
})();
