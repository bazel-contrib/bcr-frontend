/** @fileoverview Bazel workspace registrations and command control. */
goog.module("bcrfrontend.bazelFrontend");

const dom = goog.require("goog.dom");
const { createDom } = dom;
const events = goog.require("goog.events");
const soy = goog.require("goog.soy");
const { Component, Route } = goog.require("stack.ui");
const { formatBytes } = goog.require("bcrfrontend.invocationFormat");
const { ToolSetting, toolSetting, schedulerOrigin } = goog.require(
	"bcrfrontend.toolSettings",
);
const { bazelFrontend } = goog.require("soy.bcrfrontend.tools");

/** @typedef {!Object<string, *>} */
let Record;

const PATH = "/tools/bazel-frontend";
const API = "/api/bazel-frontend/frontends";

/**
 * @param {string} path
 * @param {!AbortSignal} signal
 * @param {!Record=} body
 * @return {!Promise<!Record>}
 */
async function frontendRequest(path, signal, body) {
	const token = toolSetting(ToolSetting.BAZEL_FRONTEND_CONTROL_TOKEN);
	if (!token) throw new Error("Set a control token in Tools settings.");
	const origin = schedulerOrigin(
		toolSetting(ToolSetting.BAZEL_FRONTEND_ORIGIN),
	);
	const headers = new Headers();
	headers.set("Authorization", "Bearer " + token);
	if (body) headers.set("Content-Type", "application/json");
	const response = await fetch(origin + API + path, {
		signal,
		headers,
		method: body ? "POST" : "GET",
		body: body ? JSON.stringify(body) : undefined,
		cache: "no-store",
		credentials: "omit",
		redirect: "error",
	});
	if (!response.ok) {
		const message =
			response.status === 404
				? "Frontend or Bazel Frontend API was not found."
				: (await response.text()).trim();
		throw new Error(message.slice(0, 250) || "HTTP " + response.status);
	}
	return /** @type {!Record} */ (await response.json());
}

/**
 * @param {string} id
 * @return {string}
 */
function frontendPath(id) {
	return PATH + "/frontend" + (id ? "/" + encodeURIComponent(id) : "");
}

/**
 * @param {string} value
 * @return {!Array<string>}
 */
function argumentsFromLines(value) {
	return value.split(/\r?\n/).filter((line) => line.trim() !== "");
}

/**
 * @param {*} state
 * @return {string}
 */
function stateName(state) {
	return String(state || "")
		.replace("OPERATION_STATE_", "")
		.toLowerCase();
}

/**
 * @param {string} state
 * @return {boolean}
 */
function activeState(state) {
	return ["queued", "running", "cancelling"].includes(state);
}

/**
 * @param {*} millis
 * @return {string}
 */
function timeLabel(millis) {
	return millis ? new Date(Number(millis)).toLocaleString() : "—";
}

/**
 * @param {boolean} online
 * @return {!Element}
 */
function presence(online) {
	return createDom(
		"span",
		{ class: "Label " + (online ? "Label--success" : "") },
		online ? "Online" : "Offline",
	);
}

/**
 * @param {string} message
 * @return {!Element}
 */
function blank(message) {
	return createDom("p", { class: "color-fg-muted" }, message);
}

/**
 * @param {!Array<!Record>} frontends
 * @return {!Element}
 */
function frontendList(frontends) {
	if (!frontends.length) return blank("No frontends have registered yet.");
	const headings = ["Frontend", "Workspace", "Platform", "Status", "Last seen"];
	return createDom(
		"div",
		{ class: "rex-table-scroll" },
		createDom(
			"table",
			{ class: "rex-table", "aria-label": "Registered frontends" },
			createDom(
				"thead",
				{},
				createDom(
					"tr",
					{},
					headings.map((/** string */ name) =>
						createDom("th", { scope: "col" }, name),
					),
				),
			),
			createDom(
				"tbody",
				{},
				frontends.map((/** !Record */ frontend) =>
					createDom(
						"tr",
						{},
						createDom(
							"td",
							{},
							createDom(
								"a",
								{ href: frontendPath(String(frontend["id"])) },
								String(frontend["hostname"] || frontend["id"]),
							),
						),
						createDom(
							"td",
							{ class: "text-mono bf-break" },
							String(frontend["workspace"] || "—"),
						),
						createDom("td", {}, String(frontend["platform"] || "—")),
						createDom("td", {}, presence(Boolean(frontend["online"]))),
						createDom(
							"td",
							{},
							frontend["online"] ? "Now" : timeLabel(frontend["lastSeenMs"]),
						),
					),
				),
			),
		),
	);
}

/**
 * @param {*} free
 * @param {*} total
 * @return {string}
 */
function capacity(free, total) {
	return total
		? formatBytes(Number(free) || 0) +
				" available of " +
				formatBytes(Number(total))
		: "Unavailable";
}

/**
 * @param {!Record} frontend
 * @return {!Element}
 */
function frontendSummary(frontend) {
	const resources = /** @type {!Record} */ (frontend["resources"] || {});
	const info = /** @type {!Record} */ (frontend["bazelInfo"] || {});
	const cards = [
		[
			"CPU",
			resources["logicalCpus"]
				? String(resources["logicalCpus"]) + " logical cores"
				: "Unavailable",
		],
		[
			"Memory",
			capacity(
				resources["memoryAvailableBytes"],
				resources["memoryTotalBytes"],
			),
		],
		[
			"Workspace disk",
			capacity(resources["diskAvailableBytes"], resources["diskTotalBytes"]),
		],
	];
	const details = createDom(
		"details",
		{ class: "mt-3" },
		createDom("summary", {}, "Bazel info"),
	);
	const keys = Object.keys(info).sort();
	if (keys.length) {
		const values = createDom("dl", { class: "bf-info mt-2" });
		for (const key of keys) {
			values.append(
				createDom("dt", {}, key),
				createDom("dd", { class: "text-mono bf-break" }, String(info[key])),
			);
		}
		details.append(values);
	} else {
		details.append(
			blank(String(frontend["infoError"] || "Bazel info is unavailable.")),
		);
	}
	return createDom(
		"div",
		{},
		createDom(
			"div",
			{ class: "bes-backend-actions" },
			createDom(
				"h2",
				{ class: "h3 mb-0" },
				String(frontend["hostname"] || frontend["id"]),
			),
			presence(Boolean(frontend["online"])),
		),
		createDom("p", { class: "color-fg-muted mb-3 bf-break" }, [
			createDom("code", {}, String(frontend["workspace"] || "—")),
			" · " +
				String(frontend["platform"] || "—") +
				(frontend["online"]
					? ""
					: " · Last seen " + timeLabel(frontend["lastSeenMs"])),
		]),
		createDom(
			"div",
			{ class: "bf-resources" },
			cards.map((/** !Array<string> */ [label, value]) =>
				createDom(
					"dl",
					{ class: "cache-dashboard-card" },
					createDom("dt", { class: "color-fg-muted text-small" }, label),
					createDom("dd", {}, value),
				),
			),
		),
		details,
	);
}

/**
 * @param {!Record} op
 * @return {string}
 */
function commandLine(op) {
	const command = /** @type {!Record} */ (op["command"] || {});
	const startup = /** @type {!Array<string>} */ (command["startupArgs"] || []);
	const args = /** @type {!Array<string>} */ (command["args"] || []);
	return [
		"bazel",
		...startup,
		...(command["invoke"] ? ["invoke"] : []),
		String(command["command"]),
		...args,
	]
		.map((/** string */ arg) =>
			/^[\w/@:.,=+-]+$/.test(arg) ? arg : JSON.stringify(arg),
		)
		.join(" ");
}

/**
 * @param {!Record} op
 * @param {boolean} canRun
 * @return {!Element}
 */
function operationRow(op, canRun) {
	const state = stateName(op["state"]);
	const style =
		state === "succeeded"
			? " Label--success"
			: state === "failed"
				? " Label--danger"
				: activeState(state)
					? " Label--attention"
					: "";
	const button = createDom(
		"button",
		{
			class: "btn btn-sm " + (activeState(state) ? "btn-danger" : ""),
			type: "button",
			"data-bf-operation": String(op["id"]),
			"data-bf-operation-action": activeState(state) ? "cancel" : "rerun",
		},
		activeState(state) ? "Cancel" : "Run again",
	);
	button.toggleAttribute(
		"disabled",
		activeState(state) ? state === "cancelling" : !canRun,
	);
	const output = op["outputTail"]
		? createDom(
				"details",
				{ class: "mt-1" },
				createDom("summary", {}, "Output tail"),
				createDom("pre", { class: "bf-output" }, String(op["outputTail"])),
			)
		: null;
	let result = timeLabel(op["startedAtMs"] || op["queuedAtMs"]);
	if (op["exitCode"] !== undefined)
		result += " · Exit " + String(op["exitCode"]);
	return createDom(
		"li",
		{ class: "py-2 border-top" },
		createDom(
			"div",
			{ class: "bf-operation" },
			createDom(
				"div",
				{ class: "bf-break" },
				createDom("code", {}, commandLine(op)),
				createDom(
					"div",
					{ class: "bes-backend-actions mt-1" },
					createDom(
						"span",
						{ class: "Label" + style },
						state.slice(0, 1).toUpperCase() + state.slice(1),
					),
					createDom("span", { class: "color-fg-muted text-small" }, result),
				),
			),
			button,
		),
		output,
	);
}

class BazelFrontendComponent extends Component {
	/** @param {?dom.DomHelper=} helper */
	constructor(helper) {
		super(helper);
		this.detail_ = false;
		this.frontendID_ = "";
		this.selected_ = "";
		/** @type {?AbortController} */
		this.connection_ = null;
		this.timer_ = 0;
		this.pending_ = false;
		this.canRun_ = false;
		this.summaryKey_ = "";
		this.historyKey_ = "";
		this.listKey_ = "";
		/** @type {!Array<!Record>} */
		this.operations_ = [];
	}

	/** @override */
	createDom() {
		this.setElementInternal(soy.renderAsElement(bazelFrontend));
	}

	/** @override */
	enterDocument() {
		super.enterDocument();
		this.getHandler().listen(this.field_("connect"), "click", () =>
			this.connect_(),
		);
		this.getHandler().listen(
			this.field_("frontend"),
			"click",
			(/** !events.BrowserEvent */ event) => {
				if (!(event.target instanceof HTMLButtonElement)) return;
				const button = event.target;
				const command = button.getAttribute("data-bf-command");
				if (command && this.canRun_) {
					const args = /** @type {!HTMLTextAreaElement} */ (
						this.field_("args")
					);
					const startup = /** @type {!HTMLTextAreaElement} */ (
						this.field_("startup-args")
					);
					const capture = /** @type {!HTMLInputElement} */ (
						this.field_("invoke")
					);
					void this.action_("/commands", {
						"command": command,
						"args": argumentsFromLines(args.value),
						"startupArgs": argumentsFromLines(startup.value),
						"invoke": command === "build" && capture.checked,
					});
				} else if (button.hasAttribute("data-bf-operation")) {
					const id = button.getAttribute("data-bf-operation");
					const op = this.operations_.find((item) => item["id"] === id);
					if (!op) return;
					if (button.getAttribute("data-bf-operation-action") === "cancel") {
						void this.action_(
							"/commands/" + encodeURIComponent(String(id)) + "/cancel",
							{},
						);
					} else if (this.canRun_) {
						void this.action_(
							"/commands",
							/** @type {!Record} */ (op["command"]),
						);
					}
				}
			},
		);
	}

	/**
	 * @override
	 * @param {!Route} route
	 */
	goDown(route) {
		const tail = route.unmatchedPath();
		const idValid = tail.length === 2 && /^[a-f0-9]{32}$/.test(tail[1]);
		if (
			(tail.length === 1 && ["frontends", "frontend"].includes(tail[0])) ||
			(tail[0] === "frontend" && idValid)
		) {
			this.goHere(route.advance(tail.length));
		} else {
			super.goDown(route);
		}
	}

	/**
	 * @override
	 * @param {!Route} route
	 */
	goHere(route) {
		super.goHere(route);
		const tail = route.path().slice(3);
		const oldID = this.frontendID_;
		this.detail_ = tail[0] === "frontend";
		this.frontendID_ = this.detail_ && tail.length === 2 ? tail[1] : "";
		if (this.frontendID_) this.selected_ = this.frontendID_;
		this.field_("frontend-tab").setAttribute(
			"href",
			frontendPath(this.selected_),
		);
		this.setTab_("frontends", !this.detail_);
		this.setTab_("frontend", this.detail_);
		if (oldID !== this.frontendID_) {
			/** @type {!HTMLTextAreaElement} */ (this.field_("args")).value = "";
			/** @type {!HTMLTextAreaElement} */ (this.field_("startup-args")).value =
				"";
			this.field_("command-status").textContent = "";
		}
		this.connect_();
	}

	/** @override */
	hide() {
		this.stop_();
		super.hide();
	}

	/** @override */
	exitDocument() {
		this.stop_();
		super.exitDocument();
	}

	/**
	 * @private
	 * @param {string} name
	 * @param {boolean} selected
	 */
	setTab_(name, selected) {
		this.field_(name).hidden = !selected;
		const link = this.field_(name + "-tab");
		if (selected) link.setAttribute("aria-current", "location");
		else link.removeAttribute("aria-current");
	}

	/**
	 * @private
	 * @param {string} name
	 * @return {!HTMLElement}
	 */
	field_(name) {
		return /** @type {!HTMLElement} */ (
			this.getElementStrict().querySelector('[data-bf="' + name + '"]')
		);
	}

	/** @private */
	stop_() {
		window.clearTimeout(this.timer_);
		this.connection_?.abort();
		this.connection_ = null;
		this.pending_ = false;
		this.canRun_ = false;
	}

	/**
	 * @private
	 * @param {string} name
	 * @param {string=} detail
	 */
	status_(name, detail = "") {
		const label = this.field_("status");
		label.textContent = name;
		label.className =
			"Label" +
			(name === "Connected"
				? " Label--success"
				: name === "Connection error"
					? " Label--danger"
					: "");
		this.field_("connection-detail").textContent = detail;
	}

	/** @private */
	connect_() {
		this.stop_();
		this.listKey_ = this.summaryKey_ = this.historyKey_ = "";
		this.operations_ = [];
		const configured = Boolean(
			toolSetting(ToolSetting.BAZEL_FRONTEND_CONTROL_TOKEN),
		);
		this.field_("frontends").replaceChildren(
			blank(
				configured
					? "Loading frontends…"
					: "Connect to a Bazel Frontend backend.",
			),
		);
		this.field_("summary").replaceChildren(
			blank(
				this.frontendID_
					? "Loading frontend…"
					: "Select a frontend from the Frontends tab.",
			),
		);
		this.field_("commands").hidden = true;
		this.field_("history").hidden = true;
		if (!configured) {
			this.status_("Disconnected", "Set a control token in Tools settings.");
			return;
		}
		this.status_("Connecting");
		this.connection_ = new AbortController();
		void this.poll_(this.connection_);
	}

	/**
	 * @private
	 * @param {!AbortController} connection
	 */
	async poll_(connection) {
		const path = this.frontendID_
			? "/" + encodeURIComponent(this.frontendID_)
			: "";
		try {
			const snapshot = await frontendRequest(path, connection.signal);
			if (connection.signal.aborted) return;
			this.status_("Connected");
			if (!this.detail_) {
				const frontends = /** @type {!Array<!Record>} */ (
					snapshot["frontends"] || []
				);
				const key = JSON.stringify(
					frontends.map((/** !Record */ row) => [
						row["id"],
						row["hostname"],
						row["workspace"],
						row["platform"],
						row["online"],
						row["online"] ? "" : row["lastSeenMs"],
					]),
				);
				if (key !== this.listKey_) {
					this.field_("frontends").replaceChildren(frontendList(frontends));
					this.listKey_ = key;
				}
			}
			if (this.detail_ && this.frontendID_) this.renderFrontend_(snapshot);
		} catch (/** @type {*} */ error) {
			if (connection.signal.aborted) return;
			this.status_(
				"Connection error",
				error instanceof Error ? error.message : "Could not load the frontend.",
			);
			this.canRun_ = false;
			this.field_("commands").hidden = true;
			this.field_("history").hidden = true;
			this.historyKey_ = "";
			this.listKey_ = this.summaryKey_ = "";
			const section = this.detail_ ? "summary" : "frontends";
			this.field_(section).replaceChildren(blank("Waiting for the backend."));
		} finally {
			if (!connection.signal.aborted)
				this.timer_ = window.setTimeout(
					() => void this.poll_(connection),
					2000,
				);
		}
	}

	/**
	 * @private
	 * @param {!Record} frontend
	 */
	renderFrontend_(frontend) {
		const summary = this.field_("summary");
		const key = JSON.stringify({
			...frontend,
			"operations": null,
			"lastSeenMs": frontend["online"] ? null : frontend["lastSeenMs"],
		});
		if (this.summaryKey_ !== key) {
			const opened = Boolean(summary.querySelector("details[open]"));
			summary.replaceChildren(frontendSummary(frontend));
			summary.querySelector("details")?.toggleAttribute("open", opened);
			this.summaryKey_ = key;
		}
		this.operations_ = /** @type {!Array<!Record>} */ (
			frontend["operations"] || []
		);
		this.canRun_ =
			Boolean(frontend["online"]) &&
			!activeState(stateName(this.operations_[0]?.["state"]));
		this.field_("commands").hidden = false;
		for (const button of this.field_("commands").querySelectorAll(
			"[data-bf-command]",
		))
			button.toggleAttribute("disabled", !this.canRun_ || this.pending_);
		const history = this.field_("history");
		history.hidden = false;
		const historyKey = JSON.stringify([this.operations_, this.canRun_]);
		if (historyKey !== this.historyKey_) {
			history.replaceChildren(
				createDom("h2", { class: "h3 mb-3" }, "Command history"),
				this.operations_.length
					? createDom(
							"ul",
							{ class: "list-style-none mb-0" },
							this.operations_.map((op) => operationRow(op, this.canRun_)),
						)
					: blank("No commands have run on this frontend."),
			);
			this.historyKey_ = historyKey;
		}
	}

	/**
	 * @private
	 * @param {string} path
	 * @param {!Record} body
	 */
	async action_(path, body) {
		const connection = this.connection_;
		if (!connection || !this.frontendID_ || this.pending_) return;
		this.pending_ = true;
		const status = this.field_("command-status");
		status.textContent = "Sending…";
		try {
			await frontendRequest(
				"/" + encodeURIComponent(this.frontendID_) + path,
				connection.signal,
				body,
			);
			if (!connection.signal.aborted) {
				this.canRun_ = false;
				status.textContent = path.endsWith("/cancel")
					? "Cancellation requested."
					: "Command queued.";
			}
		} catch (/** @type {*} */ error) {
			if (!connection.signal.aborted)
				status.textContent =
					error instanceof Error ? error.message : "Command request failed.";
		} finally {
			if (!connection.signal.aborted) this.pending_ = false;
		}
	}
}

exports = { BazelFrontendComponent, frontendRequest };
