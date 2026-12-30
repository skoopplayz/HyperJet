"use strict";

(() => {
	const CFG = self.HYPERJET_CONFIG;
	if (!CFG?.features?.hoverPrefetch) return;

	const delay = Math.max(0, Number(CFG.features.hoverPrefetchDelayMs) || 60);
	const cooldownMs = 60_000;
	const warmed = new Map();
	let timer = null;
	let pendingUrl = null;

	function urlFor(target) {
		const node = target instanceof Element ? target.closest("[data-hyperjet-url], [data-hyperjet-prefetch]") : null;
		if (!node) return null;
		const url = node.getAttribute("data-hyperjet-url") || node.getAttribute("data-hyperjet-prefetch");
		if (!url || url.startsWith("/") || url.startsWith("#")) return null;
		return url;
	}

	async function warm(url) {
		const now = Date.now();
		if ((warmed.get(url) || 0) > now - cooldownMs) return;
		warmed.set(url, now);
		try {
			await window.hyperjetWarmUrl?.(url);
		} catch (err) {
			console.debug("[hyperjet] hover prefetch skipped:", url, err?.message || err);
		}
	}

	function schedule(url, wait) {
		clearTimeout(timer);
		pendingUrl = url;
		timer = setTimeout(() => {
			if (pendingUrl === url) warm(url);
		}, wait);
	}

	document.addEventListener(
		"pointerover",
		(event) => {
			const url = urlFor(event.target);
			if (url) schedule(url, delay);
		},
		{ passive: true }
	);

	document.addEventListener(
		"pointerout",
		(event) => {
			const from = urlFor(event.target);
			const to = urlFor(event.relatedTarget);
			if (from && from !== to) {
				clearTimeout(timer);
				if (pendingUrl === from) pendingUrl = null;
			}
		},
		{ passive: true }
	);

	document.addEventListener("focusin", (event) => {
		const url = urlFor(event.target);
		if (url) schedule(url, 0);
	});
})();
