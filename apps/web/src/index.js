import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { hostname } from "node:os";
import { existsSync } from "node:fs";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";

const publicPath = fileURLToPath(new URL("../public/", import.meta.url));
const nodeModulesPath = fileURLToPath(new URL("../node_modules/", import.meta.url));
const epoxyPath = `${nodeModulesPath}@mercuryworkshop/epoxy-transport/dist/`;
const baremuxPath = `${nodeModulesPath}@mercuryworkshop/bare-mux/dist/`;
const scramPath = `${publicPath}scram/`;

if (!existsSync(`${scramPath}scramjet.all.js`)) {
	console.error("Missing public/scram/scramjet.all.js. Run `npm run prepare:scramjet` first.");
	process.exit(1);
}

const fastify = Fastify({
	logger: false,
	serverFactory: (handler) => {
		return createServer()
			.on("request", (req, res) => {
				// Cross-origin isolation unlocks SharedArrayBuffer in the page and
				// in the service worker. The worker rewriter pool uses a shared
				// Int32Array for lock-free slot selection. COOP keeps window.opener
				// alive for OAuth popups; credentialless COEP lets auth, login, and
				// CAPTCHA/Turnstile iframes load without CORP headers.
				res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
				res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
				res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
				res.setHeader("Origin-Agent-Cluster", "?1");
				res.setHeader("X-Content-Type-Options", "nosniff");
				res.setHeader("Referrer-Policy", "no-referrer");
				res.removeHeader("X-Powered-By");
				handler(req, res);
			})
			.on("upgrade", (req, socket) => {
				// WebSocket upgrades are handled by the Rust epoxy server behind
				// Caddy. The Node app only serves static assets.
				socket.destroy();
			});
	},
});

fastify.addHook("onSend", async (request, reply, payload) => {
	// @fastify/static sets Cache-Control after setHeaders, so set the final
	// caching policy here based on the served path.
	const path = (request.url || "").split("?")[0];
	if (path === "/healthz") {
		// no-store not required; health checks should not be cached by proxies
		reply.header("Cache-Control", "no-store");
	} else if (path === "/sw.js") {
		reply.header("Cache-Control", "no-cache");
	} else if (path.startsWith("/scram/") || path.startsWith("/epoxy/") || path.startsWith("/baremux/")) {
		reply.header("Cache-Control", "public, max-age=3600");
	} else if (path === "/" || path.endsWith(".html")) {
		reply.header("Cache-Control", "no-cache");
	} else {
		reply.header("Cache-Control", "public, max-age=0, must-revalidate");
	}
	return payload;
});

fastify.get("/healthz", async (_request, reply) => {
	return reply.code(200).send({ ok: true, service: "hyperjet-web" });
});

fastify.register(fastifyStatic, {
	root: publicPath,
	prefix: "/",
	decorateReply: true,
	setHeaders(res, filePath) {
		if (filePath.endsWith("sw.js")) {
			res.setHeader("Service-Worker-Allowed", "/");
		} else if (filePath.endsWith(".wasm")) {
			res.setHeader("Content-Type", "application/wasm");
		}
	},
});

// The rewriter is an ES module bundle (1.7 MB, includes the Epoxy Wasm).
fastify.register(fastifyStatic, {
	root: epoxyPath,
	prefix: "/epoxy/",
	decorateReply: false,
});

fastify.register(fastifyStatic, {
	root: baremuxPath,
	prefix: "/baremux/",
	decorateReply: false,
});

fastify.register(fastifyStatic, {
	root: scramPath,
	prefix: "/scram/",
	decorateReply: false,
});

// Local and single-container (Render) deployments do not run Neko. Serve a
// help page at /compat/ instead of a raw 503. Production Caddy handles
// /compat/* before this route when the compatibility profile is enabled.
for (const compatPath of ["/compat", "/compat/"]) {
	fastify.get(compatPath, async (_request, reply) => {
		reply.header("Cache-Control", "no-cache");
		return reply.type("text/html").sendFile("compat.html");
	});
}
fastify.get("/compat/*", async (_request, reply) => {
	reply.header("Cache-Control", "no-cache");
	return reply.type("text/html").sendFile("compat.html");
});

fastify.setNotFoundHandler((request, reply) => {
	if (request.url.startsWith("/scram/") || request.url.startsWith("/epoxy/") || request.url.startsWith("/baremux/")) {
		return reply.code(404).send("Not found");
	}
	return reply.code(404).type("text/html").sendFile("404.html");
});

fastify.server.on("listening", () => {
	const address = fastify.server.address();
	console.log(`HyperJet web listening on http://${hostname()}:${address.port}`);
	if (!process.env.HYPERJET_QUIET) {
		console.log("  static root: public/");
		console.log("  transport:   /epoxy/index.mjs -> /wisp/ (Rust epoxy server)");
	}
});

function shutdown() {
	fastify.close().finally(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

let port = Number.parseInt(process.env.PORT || "", 10);
if (Number.isNaN(port)) port = 8080;
fastify.listen({ port, host: "0.0.0.0" });
