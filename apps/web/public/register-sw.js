"use strict";

const stockSW = (self.HYPERJET_CONFIG && self.HYPERJET_CONFIG.proxy.serviceWorkerUrl) || "/sw.js";
const swAllowedHostnames = ["localhost", "127.0.0.1"];
let swRegistrationPromise = null;

function waitForController(timeoutMs = 6000) {
	return new Promise((resolve) => {
		if (navigator.serviceWorker.controller) {
			resolve(true);
			return;
		}
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			navigator.serviceWorker.removeEventListener("controllerchange", onChange);
			resolve(value);
		};
		const onChange = () => {
			if (navigator.serviceWorker.controller) finish(true);
		};
		const timer = setTimeout(() => finish(!!navigator.serviceWorker.controller), timeoutMs);
		navigator.serviceWorker.addEventListener("controllerchange", onChange);
	});
}

/**
 * Register the HyperJet service worker and resolve to true once it controls
 * this page. Shared by launch, prefetch, and 404.html.
 */
async function registerSW() {
	if (swRegistrationPromise) return swRegistrationPromise;

	if (!("serviceWorker" in navigator)) {
		if (location.protocol !== "https:" && !swAllowedHostnames.includes(location.hostname)) {
			throw new Error("Service workers need HTTPS (or localhost).");
		}
		throw new Error("This browser does not support service workers.");
	}

	swRegistrationPromise = (async () => {
		try {
			await navigator.serviceWorker.register(stockSW, { scope: "/" });
			await navigator.serviceWorker.ready;
			return await waitForController();
		} catch (err) {
			swRegistrationPromise = null;
			throw err;
		}
	})();

	return swRegistrationPromise;
}
