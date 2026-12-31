// Browser smoke matrix for a running HyperJet shell (core or demo container).
//
// Usage:
//   npm i -D playwright && npx playwright install chromium
//   HYPERJET_URL=http://127.0.0.1:10000 npm run smoke:matrix
//
// Checks:
//   - cross-origin isolation and SharedArrayBuffer are active
//   - example.com loads through the proxy
//   - YouTube home loads and shows no false auth-wall overlay after 5 seconds
//   - Discord /login renders its email and password fields
//   - OAuth popup from a proxied frame keeps window.opener
//   - the Neko compat popup opens /compat/ without an opener

import process from "node:process";

let chromium;
try {
	({ chromium } = await import("playwright"));
} catch {
	console.error("This script needs Playwright: npm i -D playwright && npx playwright install chromium");
	process.exit(2);
}

const baseUrl = (process.env.HYPERJET_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const results = [];

function record(name, pass, detail = "") {
	results.push({ name, pass, detail });
	console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
}

async function waitForController(page) {
	for (let attempt = 0; attempt < 2; attempt++) {
		await page.waitForTimeout(1500);
		const ready = await page.evaluate(async () => {
			if (!("serviceWorker" in navigator)) return false;
			await navigator.serviceWorker.ready;
			return !!navigator.serviceWorker.controller;
		});
		if (ready) return true;
		await page.reload({ waitUntil: "load" });
	}
	return false;
}

async function launch(page, url) {
	await page.evaluate((target) => {
		window.HyperJetErrorPage?.hide();
		window.launch(target);
	}, url);
}

async function frameState(page) {
	return page.evaluate(() => {
		const frame = document.getElementById("sj-frame");
		let doc = null;
		try {
			doc = frame?.contentDocument;
		} catch {}
		const overlay = document.getElementById("hj-error-overlay");
		return {
			src: frame?.src || "",
			title: doc?.title || "",
			text: doc?.body?.innerText || "",
			overlayVisible: !!overlay && !overlay.hidden && getComputedStyle(overlay).display !== "none",
		};
	});
}

async function waitForFrame(page, predicate, timeout = 30000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const state = await frameState(page);
		if (predicate(state)) return state;
		await page.waitForTimeout(500);
	}
	return frameState(page);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(error.message));

try {
	await page.goto(baseUrl + "/", { waitUntil: "load" });
	const controlled = await waitForController(page);
	record("service worker controls the shell", controlled);

	const isolation = await page.evaluate(() => ({
		coi: self.crossOriginIsolated,
		sab: typeof SharedArrayBuffer,
	}));
	record(
		"cross-origin isolation and SharedArrayBuffer",
		isolation.coi === true && isolation.sab === "function",
		`crossOriginIsolated=${isolation.coi}, SharedArrayBuffer=${isolation.sab}`
	);

	await launch(page, "https://example.com/");
	const example = await waitForFrame(page, (s) => s.title.includes("Example Domain"));
	record("example.com loads", example.title.includes("Example Domain"), example.title);

	let oauthPopup = null;
	const oauthPopupPromise = context.waitForEvent("page", { timeout: 10000 }).catch(() => null);
	await page.evaluate(() => {
		document.getElementById("sj-frame").contentWindow.open("https://example.com/?oauth=matrix", "_blank");
	});
	oauthPopup = await oauthPopupPromise;
	if (oauthPopup) {
		await oauthPopup.waitForURL((url) => url.toString().includes("oauth=matrix"), { timeout: 10000 }).catch(() => {});
		await oauthPopup.waitForLoadState("domcontentloaded").catch(() => {});
	}
	const oauthOpened = !!oauthPopup && oauthPopup.url().includes("oauth=matrix");
	const oauthHasOpener = oauthOpened
		? await oauthPopup.evaluate(() => !!window.opener).catch(() => false)
		: false;
	record("OAuth popup keeps opener", oauthOpened && oauthHasOpener, oauthPopup?.url() || "no popup");
	if (oauthPopup) await oauthPopup.close();

	await launch(page, "https://www.youtube.com/");
	const youtube = await waitForFrame(page, (s) => s.title.toLowerCase().includes("youtube"));
	await page.waitForTimeout(5000);
	const youtubeAfter = await frameState(page);
	record(
		"YouTube home without false auth-wall overlay",
		youtube.title.toLowerCase().includes("youtube") && !youtubeAfter.overlayVisible,
		youtubeAfter.title
	);

	await launch(page, "https://discord.com/login");
	const discord = await waitForFrame(page, (s) => s.title.toLowerCase().includes("discord"));
	let discordFields = false;
	const discordDeadline = Date.now() + 20000;
	while (Date.now() < discordDeadline && !discordFields) {
		discordFields = await page.evaluate(() => {
			const doc = document.getElementById("sj-frame")?.contentDocument;
			return !!doc?.querySelector('input[name="email"]') && !!doc?.querySelector('input[name="password"]');
		});
		if (!discordFields) await page.waitForTimeout(500);
	}
	record("Discord /login renders", discord.title.toLowerCase().includes("discord") && discordFields, discord.title);

	await page.evaluate(() => window.HyperJetErrorPage?.show("auth-wall", "matrix test"));
	const compatPromise = context.waitForEvent("page", { timeout: 10000 }).catch(() => null);
	await page.waitForSelector("#hj-error-neko", { timeout: 5000 });
	await page.click("#hj-error-neko");
	const compatPopup = await compatPromise;
	if (compatPopup) {
		await compatPopup.waitForURL((url) => url.toString().includes("/compat/"), { timeout: 10000 }).catch(() => {});
		await compatPopup.waitForLoadState("domcontentloaded").catch(() => {});
	}
	const compatOk = !!compatPopup && compatPopup.url().includes("/compat/");
	const compatNoOpener = compatOk
		? await compatPopup.evaluate(() => window.opener === null).catch(() => false)
		: false;
	record("compat popup opens without opener", compatOk && compatNoOpener, compatPopup?.url() || "no popup");
	if (compatPopup) await compatPopup.close();

	record("no uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join("; "));
} finally {
	await context.close();
	await browser.close();
}

const failed = results.filter((result) => !result.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
