/** @fileoverview Browser preferences shared by the Tools settings and tools. */
goog.module("bcrfrontend.toolSettings");

/** @enum {string} */
const ToolSetting = {
	BUILD_EVENT_BACKEND: "bcr.tools.build-event-backend",
	BUILD_EVENT_FOLLOW: "bcr.tools.build-event-follow",
	BUILD_EVENT_AUTO_LOAD: "bcr.tools.build-event-auto-load",
	REMOTE_EXECUTION_SCHEDULER: "bcr.tools.remote-execution-scheduler",
	REMOTE_EXECUTION_VIEWER_TOKEN: "bcr.tools.remote-execution-viewer-token",
	REMOTE_EXECUTION_ADMIN_ORIGIN: "bcr.tools.remote-execution-admin-origin",
	REMOTE_EXECUTION_ADMIN_TOKEN: "bcr.tools.remote-execution-admin-token",
	REMOTE_CACHE_STATUS: "bcr.tools.remote-cache-status",
	REMOTE_CACHE_CONNECTED: "bcr.tools.remote-cache-connected",
	BAZEL_FRONTEND_ORIGIN: "bcr.tools.bazel-frontend-origin",
	BAZEL_FRONTEND_CONTROL_TOKEN: "bcr.tools.bazel-frontend-control-token",
	BAZEL_BES_BACKEND: "bcr.tools.bazel-bes-backend",
	BAZEL_REMOTE_CACHE: "bcr.tools.bazel-remote-cache",
	BAZEL_REMOTE_EXECUTOR: "bcr.tools.bazel-remote-executor",
	WORKER_ENDPOINT: "bcr.tools.worker-endpoint",
	REMOTE_WORKER_INPUT_LIMIT: "bcr.tools.remote-worker-input-limit",
	REMOTE_WORKER_AUTO_JOIN: "bcr.tools.remote-worker-auto-join",
	REMOTE_WORKER_AUTO_REJOIN: "bcr.tools.remote-worker-auto-rejoin",
};

/**
 * @param {!ToolSetting} key
 * @return {string}
 */
function readToolSetting(key) {
	try {
		const origin = credentialOrigin(key);
		if (origin !== null) return readToolCredential(key, origin);
		const saved = window.localStorage.getItem(key);
		if (saved !== null) return saved;
		const session = window.sessionStorage.getItem(key) || "";
		if (session) {
			window.localStorage.setItem(key, session);
			window.sessionStorage.removeItem(key);
		}
		return session;
	} catch (_error) {
		return "";
	}
}

/**
 * @param {!ToolSetting} key
 * @param {string} address The exact destination captured by the caller.
 * @return {string}
 */
function readToolCredential(key, address) {
	try {
		const saved = window.localStorage.getItem(key);
		if (!saved || !saved.startsWith("[")) return "";
		const pair = /** @type {!Array<string>} */ (JSON.parse(saved));
		return pair[0] === address ? pair[1] || "" : "";
	} catch (_error) {
		return "";
	}
}

/**
 * @param {!ToolSetting} key
 * @param {string} value
 * @param {string=} boundOrigin
 * @return {boolean}
 */
function writeToolSetting(key, value, boundOrigin) {
	try {
		const origin = credentialOrigin(key);
		if (origin !== null) {
			// Store the endpoint and secret together. Another tab cannot see a mixed pair.
			window.localStorage.setItem(
				key,
				JSON.stringify([boundOrigin ?? origin, value.trim()]),
			);
		} else {
			window.localStorage.setItem(key, value.trim());
		}
		return true;
	} catch (_error) {
		return false;
	}
}

/** @return {string} */
function defaultToolOrigin() {
	return document.querySelector(
		'meta[name="bcr-tool-origin"][content="same-origin"]',
	)
		? window.location.origin
		: "http://localhost:1974";
}

/**
 * @param {!ToolSetting} key
 * @return {string}
 */
function toolSetting(key) {
	const saved = readToolSetting(key);
	if (saved) return saved;
	switch (key) {
		case ToolSetting.BUILD_EVENT_FOLLOW:
		case ToolSetting.BUILD_EVENT_AUTO_LOAD:
		case ToolSetting.REMOTE_WORKER_AUTO_REJOIN:
			return "1";
		case ToolSetting.BUILD_EVENT_BACKEND:
			// This deployment proxies the invocation API on the same origin.
			return window.location.origin === "https://bazel.grpc.run"
				? window.location.origin
				: defaultToolOrigin();
		case ToolSetting.REMOTE_EXECUTION_SCHEDULER:
		case ToolSetting.REMOTE_CACHE_STATUS:
		case ToolSetting.BAZEL_FRONTEND_ORIGIN:
		case ToolSetting.WORKER_ENDPOINT:
			return defaultToolOrigin();
		case ToolSetting.REMOTE_EXECUTION_ADMIN_ORIGIN: {
			const scheduler = readToolSetting(ToolSetting.REMOTE_EXECUTION_SCHEDULER);
			return scheduler && !scheduler.startsWith("bcr-iroh-v1:")
				? scheduler
				: defaultToolOrigin();
		}
		case ToolSetting.BAZEL_BES_BACKEND:
			return "grpc://localhost:1973";
		case ToolSetting.BAZEL_REMOTE_CACHE:
			return "grpc://localhost:1972";
		case ToolSetting.BAZEL_REMOTE_EXECUTOR:
			return "grpc://localhost:1971";
		case ToolSetting.REMOTE_WORKER_INPUT_LIMIT:
			return "64";
		default:
			return "";
	}
}

/**
 * @param {!ToolSetting} key
 * @return {?string}
 */
function credentialOrigin(key) {
	switch (key) {
		case ToolSetting.BAZEL_FRONTEND_CONTROL_TOKEN:
			return toolSetting(ToolSetting.BAZEL_FRONTEND_ORIGIN);
		case ToolSetting.REMOTE_EXECUTION_ADMIN_TOKEN:
			return toolSetting(ToolSetting.REMOTE_EXECUTION_ADMIN_ORIGIN);
		case ToolSetting.REMOTE_EXECUTION_VIEWER_TOKEN:
			return toolSetting(ToolSetting.REMOTE_EXECUTION_SCHEDULER);
		default:
			return null;
	}
}

/**
 * @param {string} address
 * @return {!URL}
 */
function httpURL(address) {
	const url = new URL(address);
	if (url.protocol !== "http:" && url.protocol !== "https:")
		throw new Error("Use an HTTP or HTTPS URL.");
	if (url.username || url.password || url.search || url.hash)
		throw new Error("Use a URL without credentials, a query, or a fragment.");
	return url;
}

/**
 * @param {string} address
 * @return {string}
 */
function schedulerOrigin(address) {
	const url = httpURL(address);
	if (
		url.pathname !== "/" ||
		(url.protocol === "http:" &&
			!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
	)
		throw new Error(
			"Enter the scheduler’s HTTPS origin or a loopback HTTP origin.",
		);
	return url.origin;
}

/**
 * @param {string} address
 * @return {string}
 */
function cacheStatusURL(address) {
	const url = httpURL(address);
	const path = url.pathname.replace(/\/$/, "");
	url.pathname = path.endsWith("/api/remote-cache/status")
		? path
		: path + "/api/remote-cache/status";
	return url.href;
}

exports = {
	ToolSetting,
	readToolSetting,
	readToolCredential,
	writeToolSetting,
	toolSetting,
	defaultToolOrigin,
	schedulerOrigin,
	cacheStatusURL,
};
