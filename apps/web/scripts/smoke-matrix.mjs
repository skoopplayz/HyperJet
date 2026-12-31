// Browser smoke matrix for a running HyperJet shell (core or demo container).
//
// Usage:
//   npm i -D playwright && npx playwright install chromium
//   HYPERJET_URL=http://127.0.0.1:10000 npm run smoke:matrix
//
// Checks:
//   - cross-origin isolation and SharedArrayBuffer are active
//   - example.com loads through the proxy
//   - a login POST navigation to Spotify shows the auth-wall card
//   - direct accounts.google.com and Spotify login show the auth-wall card
//   - a non-login Spotify page shows no auth-wall card
//   - YouTube home loads and shows no false auth-wall overlay after 5 seconds
//   - YouTube watch loads in the frame without a renderer crash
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
	try {
		return await page.evaluate(() => {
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
				overlayReason: overlay?.querySelector("#hj-error-reason")?.textContent || "",
				crashed: false,
			};
		});
	} catch (error) {
		return {
			src: "",
			title: "",
			text: "",
			overlayVisible: false,
			overlayReason: "",
			crashed: true,
			error: String(error?.message || error),
		};
	}
}

async function waitForFrame(page, predicate, timeout = 30000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const state = await frameState(page);
		if (state.crashed || predicate(state)) return state;
		await page.waitForTimeout(500);
	}
	return frameState(page);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
const page = await context.newPage();
const pageErrors = [];
const pageCrashes = [];
page.on("pageerror", (error) => pageErrors.push(error.message));
page.on("crash", () => pageCrashes.push("page"));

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

	// Form POST navigation to a hard auth wall. The service worker message can
	// arrive before the iframe lands on the new host; the card must still show.
	await page.evaluate((loginUrl) => {
		const frame = document.getElementById("sj-frame");
		const doc = frame.contentDocument;
		const form = doc.createElement("form");
		form.method = "POST";
		form.action = loginUrl;
		doc.body.appendChild(form);
		form.submit();
	}, "https://accounts.spotify.com/login");
	const loginPost = await waitForFrame(page, (s) => s.overlayVisible, 15000);
	record("login POST navigation shows auth-wall card", loginPost.overlayVisible && !loginPost.crashed, loginPost.overlayReason);
	await page.evaluate(() => window.HyperJetErrorPage?.hide());

	await launch(page, "https://accounts.google.com/");
	const google = await waitForFrame(page, (s) => s.overlayVisible, 15000);
	record("Google Accounts shows auth-wall card", google.overlayVisible && !google.crashed, google.overlayReason || google.title);
	await page.evaluate(() => window.HyperJetErrorPage?.hide());

	await launch(page, "https://accounts.spotify.com/login");
	const spotifyLogin = await waitForFrame(page, (s) => s.overlayVisible, 15000);
	record(
		"Spotify login shows auth-wall card",
		spotifyLogin.overlayVisible && !spotifyLogin.crashed,
		spotifyLogin.overlayReason || spotifyLogin.title
	);
	await page.evaluate(() => window.HyperJetErrorPage?.hide());

	await launch(page, "https://accounts.spotify.com/en/status");
	const spotifyStatus = await waitForFrame(
		page,
		(s) => s.title.length > 0 || s.text.trim().length > 0 || s.overlayVisible,
		15000
	);
	await page.waitForTimeout(2500);
	const spotifyStatusAfter = await frameState(page);
	record(
		"Spotify status page shows no auth-wall card",
		!spotifyStatus.crashed &&
			!spotifyStatusAfter.crashed &&
			!spotifyStatusAfter.overlayVisible &&
			spotifyStatusAfter.title.length > 0,
		spotifyStatusAfter.title
	);

	await launch(page, "https://www.youtube.com/");
	const youtube = await waitForFrame(page, (s) => s.title.toLowerCase().includes("youtube"));
	await page.waitForTimeout(5000);
	const youtubeAfter = await frameState(page);
	record(
		"YouTube home without false auth-wall overlay",
		!youtube.crashed &&
			!youtubeAfter.crashed &&
			youtube.title.toLowerCase().includes("youtube") &&
			!youtubeAfter.overlayVisible,
		youtubeAfter.title
	);

	await launch(page, "https://www.youtube.com/watch?v=sYpGJoqr3T8");
	const youtubeWatch = await waitForFrame(
		page,
		(s) => (s.title.length > 0 && !/^-\s*YouTube$/i.test(s.title.trim())) || s.crashed,
		30000
	);
	await page.waitForTimeout(6000);
	const youtubeWatchAfter = await frameState(page);
	record(
		"YouTube watch page loads in frame without crash",
		!youtubeWatch.crashed &&
			!youtubeWatchAfter.crashed &&
			!youtubeWatchAfter.overlayVisible &&
			youtubeWatchAfter.title.toLowerCase().includes("youtube") &&
			youtubeWatchAfter.text.trim().length > 20,
		youtubeWatchAfter.title || youtubeWatchAfter.error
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

	// OAuth popup from a proxied frame. window.opener can take a moment to
	// survive the proxy navigation, so wait for it instead of sampling once.
	await launch(page, "https://example.com/");
	await waitForFrame(page, (s) => s.title.includes("Example Domain"));
	const oauthPopupPromise = context.waitForEvent("page", { timeout: 10000 }).catch(() => null);
	await page.evaluate(() => {
		document.getElementById("sj-frame").contentWindow.open("https://example.com/?oauth=matrix", "_blank");
	});
	const oauthPopup = await oauthPopupPromise;
	let oauthOpened = false;
	let oauthHasOpener = false;
	if (oauthPopup) {
		await oauthPopup.waitForURL((url) => decodeURIComponent(url.toString()).includes("oauth=matrix"), { timeout: 10000 }).catch(() => {});
		await oauthPopup.waitForLoadState("domcontentloaded").catch(() => {});
		oauthOpened = decodeURIComponent(oauthPopup.url()).includes("oauth=matrix");
		const openerDeadline = Date.now() + 8000;
		while (Date.now() < openerDeadline && !oauthHasOpener) {
			oauthHasOpener = await oauthPopup.evaluate(() => !!window.opener).catch(() => false);
			if (!oauthHasOpener) await oauthPopup.waitForTimeout(200);
		}
	}
	record("OAuth popup keeps opener", oauthOpened && oauthHasOpener, oauthPopup?.url() || "no popup");
	if (oauthPopup) await oauthPopup.close();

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

	record("no renderer crashes", pageCrashes.length === 0, pageCrashes.join("; "));
	record("no uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join("; "));
} finally {
	await context.close();
	await browser.close();
}

const failed = results.filter((result) => !result.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
