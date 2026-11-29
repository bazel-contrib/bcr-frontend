/** @fileoverview Bazel workspace registrations and command control. */
goog.module("bcrfrontend.bazelFrontend");

const dom = goog.require("goog.dom");
const { createDom } = dom;
const events = goog.require("goog.events");
const soy = goog.require("goog.soy");
const { Component, Route } = goog.require("stack.ui");
const { ContentSelect } = goog.require("bcrfrontend.ContentSelect");
const { getApplication } = goog.require("bcrfrontend.common");
const { formatRelativeShort } = goog.require("bcrfrontend.format");
const { invocationStatus, renderInvocationStatusIcon } = goog.require(
	"bcrfrontend.invocationStatus",
);
const { octiconCommandPalette24, octiconDeviceDesktop24, octiconTerminal24 } =
	goog.require("octicons");
const { formatBytes } = goog.require("bcrfrontend.invocationFormat");
const { queryTargetList } = goog.require("bcrfrontend.queryTargetList");
const { moduleGraph } = goog.require("bcrfrontend.moduleGraph");
const { ToolSetting, readToolCredential, toolSetting, schedulerOrigin } =
	goog.require("bcrfrontend.toolSettings");
const { bazelFrontend, frontendCommandSelect, frontendCommandPane } =
	goog.require("soy.bcrfrontend.tools");

/** @typedef {!Object<string, *>} */
let Record;
/** @typedef {{args: string, startup: string, invoke: boolean}} */
let Draft;

const PATH = "/tools/bazel-frontend";
const API = "/api/bazel-frontend/frontends";
const COMMANDS = ["build", "test", "run", "query", "module-graph"];

/** @return {boolean} */
function useCommandKey() {
	return /^Mac/i.test(navigator.platform);
}

/**
 * @param {string} path
 * @param {!AbortSignal} signal
 * @param {!Record=} body
 * @param {?{address: string, token: string}=} credential
 * @return {!Promise<!Record>}
 */
async function frontendRequest(path, signal, body, credential) {
	return /** @type {!Record} */ (
		await (await frontendResponse(path, signal, body, credential)).json()
	);
}

/**
 * @return {{address: string, token: string}}
 */
function frontendCredential() {
	const address = toolSetting(ToolSetting.BAZEL_FRONTEND_ORIGIN);
	const token = readToolCredential(
		ToolSetting.BAZEL_FRONTEND_CONTROL_TOKEN,
		address,
	);
	return { address, token };
}

/**
 * @param {string} path
 * @param {!AbortSignal} signal
 * @param {!Record=} body
 * @param {?{address: string, token: string}=} credential
 * @return {!Promise<!Response>}
 */
async function frontendResponse(path, signal, body, credential) {
	const { address, token } = credential || frontendCredential();
	if (!token)
		throw new Error("Set a control token for this origin in Tools settings.");
	const origin = schedulerOrigin(address);
	const headers = new Headers();
	headers.set("Authorization", "Bearer " + token);
	if (body) headers.set("Content-Type", "application/json");
	const response = await fetch(origin + API + path, {
		signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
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
	return response;
}

/**
 * @param {?Record|undefined} op
 * @return {string}
 */
function operationCommand(op) {
	const command = /** @type {?Record|undefined} */ (op?.["command"]);
	return String(command?.["command"] || "");
}

/**
 * @param {string} id
 * @return {string}
 */
function frontendPath(id) {
	return PATH + "/frontend" + (id ? "/" + encodeURIComponent(id) : "");
}

/**
 * Split a command line into literal arguments. Quotes and backslashes only
 * affect token boundaries. The launcher receives argv directly.
 * @param {string} value
 * @param {string} field
 * @return {!Array<string>}
 */
function parseArguments(value, field) {
	/** @type {!Array<string>} */
	const args = [];
	let quote = "";
	let word = "";
	let started = false;
	for (let i = 0; i < value.length; i++) {
		const char = value.charAt(i);
		if (char === "\\" && quote !== "'") {
			const next = value.charAt(i + 1);
			if (!next) throw new Error("Trailing backslash in " + field + ".");
			if (next === "\n") {
				i++;
				continue;
			}
			if (!quote || ['"', "\\", "$", "`"].includes(next)) {
				word += next;
				started = true;
				i++;
				continue;
			}
		}
		if (quote) {
			if (char === quote) quote = "";
			else word += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			started = true;
		} else if (/\s/.test(char)) {
			if (started) args.push(word);
			word = "";
			started = false;
		} else {
			word += char;
			started = true;
		}
	}
	if (quote) throw new Error("Unclosed quote in " + field + ".");
	if (started) args.push(word);
	return args;
}

/**
 * @param {!Array<string>} args
 * @return {string}
 */
function formatArguments(args) {
	return args
		.map((/** string */ arg) =>
			/^[\w/@:.,=+-]+$/.test(arg)
				? arg
				: '"' + arg.replace(/["\\$`]/g, "\\$&") + '"',
		)
		.join(" ");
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
 * @param {string} message
 * @return {!Element}
 */
function blank(message) {
	return createDom("p", { "class": "color-fg-muted" }, message);
}

/**
 * @param {boolean} online
 * @return {!Element}
 */
function presenceDot(online) {
	return createDom("span", {
		"class": online ? "bf-presence bf-presence-online" : "bf-presence",
		"aria-hidden": "true",
	});
}

/**
 * @param {string} platform
 * @return {!Element}
 */
function platformBadge(platform) {
	const icon = platform.startsWith("linux/")
		? octiconTerminal24
		: platform.startsWith("darwin/")
			? octiconCommandPalette24
			: octiconDeviceDesktop24;
	return createDom(
		"div",
		{ "class": "bf-platform color-fg-muted" },
		createDom("span", { "aria-hidden": "true" }, soy.renderAsElement(icon)),
		createDom(
			"span",
			{ "class": "text-small text-mono" },
			platform || "Unknown",
		),
	);
}

/**
 * @param {!Array<!Record>} frontends
 * @return {!Element}
 */
function frontendList(frontends) {
	if (!frontends.length) return blank("No frontends have registered yet.");
	return frontendTable(
		"Registered frontends",
		"bf-frontends-table",
		["Host", "Workspace", "Platform", "Status", "Last seen"],
		frontends.map(
			/** @return {!Element} */ (/** !Record */ frontend) => {
				const online = Boolean(frontend["online"]);
				const host = String(frontend["hostname"] || frontend["id"]);
				const workspace = String(frontend["workspace"] || "—");
				const platform = String(frontend["platform"] || "—");
				const lastSeen = Number(frontend["lastSeenMs"] || 0);
				return createDom(
					"tr",
					{},
					createDom(
						"td",
						{ "class": "rex-table-value" },
						createDom(
							"a",
							{
								"href": frontendPath(String(frontend["id"])),
								"title": host,
							},
							host,
						),
					),
					createDom(
						"td",
						{
							"class": "rex-table-value text-mono text-small",
							"title": workspace,
						},
						workspace,
					),
					createDom(
						"td",
						{
							"class": "rex-table-value text-mono text-small",
							"title": platform,
						},
						platform,
					),
					createDom(
						"td",
						{},
						createDom(
							"span",
							{ "class": "bf-host" },
							presenceDot(online),
							online ? "Online" : "Offline",
						),
					),
					createDom(
						"td",
						{
							"class": "rex-table-value color-fg-muted",
							"title": timeLabel(lastSeen),
						},
						online
							? "Now"
							: lastSeen
								? formatRelativeShort(new Date(lastSeen).toISOString())
								: "—",
					),
				);
			},
		),
	);
}

/**
 * @param {string} name
 * @param {string} style
 * @param {!Array<string>} headings
 * @param {!Array<!Element>} rows
 * @return {!Element}
 */
function frontendTable(name, style, headings, rows) {
	return createDom(
		"div",
		{ "class": "rex-table-scroll bf-table-scroll" },
		createDom(
			"table",
			{ "class": "rex-table " + style, "aria-label": name },
			createDom(
				"thead",
				{},
				createDom(
					"tr",
					{},
					headings.map((/** string */ label) =>
						createDom("th", { "scope": "col" }, label),
					),
				),
			),
			createDom("tbody", {}, rows),
		),
	);
}

/**
 * @param {string} label
 * @param {string} detail
 * @param {?number} available
 * @param {?Element=} indicator
 * @return {!Element}
 */
function resourceCard(label, detail, available, indicator = null) {
	return createDom(
		"dl",
		{ "class": "bf-resource-card" },
		createDom("dt", { "class": "text-small color-fg-muted" }, label),
		createDom("dd", {}, detail),
		indicator
			? createDom("dd", {}, indicator)
			: available === null
				? createDom("dd", {
						"class": "bf-resource-track",
						"aria-hidden": "true",
					})
				: createDom(
						"dd",
						{},
						createDom("progress", {
							"max": 100,
							"value": available,
							"aria-label": label + " available",
						}),
					),
	);
}

/**
 * @param {number} cores
 * @param {?number} available
 * @return {?Element}
 */
function cpuSegments(cores, available) {
	if (cores <= 0) return null;
	const track = createDom("div", {
		"class": "bf-cpu-track",
		"role": "img",
		"aria-label":
			available === null
				? cores + " logical CPUs"
				: cores + " logical CPUs, " + available + "% idle",
	});
	track.style.setProperty("--bf-cpu-step", 100 / cores + "%");
	track.style.setProperty("--bf-cpu-gap", 20 / cores + "%");
	track.style.setProperty("--bf-cpu-available", (available ?? 0) + "%");
	return track;
}

/**
 * @param {string} label
 * @param {*} free
 * @param {*} total
 * @return {!Element}
 */
function capacityCard(label, free, total) {
	const capacity = Number(total) || 0;
	const available = Number(free) || 0;
	return resourceCard(
		label,
		capacity
			? formatBytes(available) + " of " + formatBytes(capacity) + " free"
			: "Unavailable",
		capacity ? Math.min(100, (available / capacity) * 100) : null,
	);
}

/**
 * @param {!Record} frontend
 * @return {!Element}
 */
function frontendSummary(frontend) {
	const resources = /** @type {!Record} */ (frontend["resources"] || {});
	const info = /** @type {!Record} */ (frontend["bazelInfo"] || {});
	const cpu =
		typeof resources["cpuIdlePercent"] === "number"
			? Number(resources["cpuIdlePercent"])
			: null;
	const cores = Number(resources["logicalCpus"]) || 0;
	const details = createDom(
		"details",
		{ "class": "mt-2" },
		createDom("summary", {}, "Bazel info"),
	);
	const keys = Object.keys(info).sort();
	if (keys.length) {
		const values = createDom("dl", { "class": "bf-info mt-2" });
		for (const key of keys) {
			values.append(
				createDom("dt", {}, key),
				createDom("dd", { "class": "text-mono bf-break" }, String(info[key])),
			);
		}
		details.append(values);
	} else {
		details.append(
			blank(String(frontend["infoError"] || "Bazel info is unavailable.")),
		);
	}
	const online = Boolean(frontend["online"]);
	return createDom(
		"div",
		{},
		createDom(
			"div",
			{ "class": "bf-summary-header" },
			createDom(
				"div",
				{ "class": "bf-break" },
				createDom(
					"h2",
					{ "class": "h3 mb-1 bf-host" },
					presenceDot(online),
					String(frontend["hostname"] || frontend["id"]),
				),
				createDom(
					"div",
					{ "class": "text-small color-fg-muted" },
					createDom(
						"span",
						{ "title": online ? "" : timeLabel(frontend["lastSeenMs"]) },
						online ? "Online" : "Offline",
					),
					" · ",
					createDom("code", {}, String(frontend["workspace"] || "—")),
				),
			),
			platformBadge(String(frontend["platform"] || "")),
		),
		createDom(
			"div",
			{ "class": "bf-resources" },
			resourceCard(
				"CPU",
				cores
					? (cpu === null ? "" : cpu + "% idle · ") + cores + " logical cores"
					: "Unavailable",
				cpu,
				cpuSegments(cores, cpu),
			),
			capacityCard(
				"Memory",
				resources["memoryAvailableBytes"],
				resources["memoryTotalBytes"],
			),
			capacityCard(
				"Workspace disk",
				resources["diskAvailableBytes"],
				resources["diskTotalBytes"],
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
	return formatArguments([
		"bazel",
		...startup,
		...(command["invoke"] ? ["invoke"] : []),
		...(operationCommand(op) === "module-graph"
			? ["mod", "graph", "--output=json"]
			: [String(command["command"])]),
		...args,
	]);
}

/**
 * @param {!Record} op
 * @param {boolean} canRun
 * @param {boolean} selected
 * @return {!Element}
 */
function operationRow(op, canRun, selected) {
	const state = stateName(op["state"]);
	const label = state.slice(0, 1).toUpperCase() + state.slice(1);
	const kind =
		state === "succeeded"
			? "success"
			: state === "failed"
				? "failure"
				: state === "running"
					? "running"
					: state === "cancelled" || state === "interrupted"
						? "interrupted"
						: state === "queued" || state === "cancelling"
							? "warning"
							: "unknown";
	const started = Number(op["startedAtMs"] || op["queuedAtMs"] || 0);
	const command = commandLine(op);
	const invocation = String(op["invocationId"] || "");
	const button = createDom(
		"button",
		{
			"class": "btn btn-sm" + (activeState(state) ? " btn-danger" : ""),
			"type": "button",
			"data-bf-operation": String(op["id"]),
			"data-bf-operation-action": activeState(state) ? "cancel" : "rerun",
		},
		activeState(state) ? "Cancel" : "Run again",
	);
	button.toggleAttribute(
		"disabled",
		activeState(state) ? state === "cancelling" : !canRun,
	);
	return createDom(
		"tr",
		{ "class": "bes-group-run", "data-bf-selected": String(selected) },
		createDom(
			"td",
			{},
			renderInvocationStatusIcon(
				invocationStatus(
					label,
					kind,
					typeof op["exitCode"] === "number" ? Number(op["exitCode"]) : null,
				),
			),
		),
		createDom(
			"td",
			{},
			invocation
				? createDom(
						"a",
						{
							"class": "text-mono text-small bes-group-run-id",
							"title": invocation,
							"href": "/tools/invocation/" + encodeURIComponent(invocation),
						},
						invocation,
					)
				: "—",
		),
		createDom(
			"td",
			{},
			createDom(
				"button",
				{
					"type": "button",
					"class": "btn-link bes-group-run-command text-mono",
					"title": command,
					"aria-pressed": String(selected),
					"data-bf-operation": String(op["id"]),
					"data-bf-operation-action": "output",
				},
				command,
			),
		),
		createDom(
			"td",
			{
				"class": "rex-table-value color-fg-muted",
				"title": timeLabel(started),
			},
			started ? formatRelativeShort(new Date(started).toISOString()) : "—",
		),
		createDom("td", {}, button),
	);
}

/**
 * @param {?Record} op
 * @return {string}
 */
function outputText(op) {
	if (!op) return "";
	return String(op["outputTail"] || "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\r\n?/g, "\n");
}

/** Routes one frontend's command panes through the shared Select lifecycle. */
class FrontendCommandSelect extends ContentSelect {
	/**
	 * @param {string} frontendID
	 * @param {?dom.DomHelper=} helper
	 */
	constructor(frontendID, helper) {
		super(helper);
		this.frontendID_ = frontendID;
	}

	/** @override */
	createDom() {
		this.setElementInternal(
			soy.renderAsElement(frontendCommandSelect, {
				path: frontendPath(this.frontendID_),
			}),
		);
	}

	/** @override @param {!Route} route */
	goHere(route) {
		this.select("build", route.add("build"));
	}

	/**
	 * @override
	 * @param {string} name
	 * @param {!Route} route
	 */
	select(name, route) {
		super.select(name, route);
		for (const tab of this.getElementStrict().querySelectorAll(
			"[data-bf-tab]",
		)) {
			if (tab.getAttribute("data-bf-tab") === this.getCurrentTabName())
				tab.setAttribute("aria-current", "location");
			else tab.removeAttribute("aria-current");
		}
	}

	/**
	 * @override
	 * @param {string} name
	 * @param {!Route} route
	 */
	selectFail(name, route) {
		if (!COMMANDS.includes(name)) {
			super.selectFail(name, route);
			return;
		}
		this.addTab(name, new FrontendCommandComponent(this.dom_));
		this.select(name, route);
	}
}

class FrontendCommandComponent extends Component {
	/** @override */
	createDom() {
		this.setElementInternal(
			soy.renderAsElement(frontendCommandPane, {
				shortcut: useCommandKey() ? "Meta+Enter" : "Control+Enter",
			}),
		);
	}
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
		/** @private @type {?{address: string, token: string}} */
		this.credential_ = null;
		this.resultRequest_ = 0;
		this.feedback_ = "";
		/** @type {!Map<string, !Record>} */ this.prefills_ = new Map();
		this.timer_ = 0;
		this.pending_ = false;
		this.canRun_ = false;
		this.summaryKey_ = "";
		this.historyKey_ = "";
		this.listKey_ = "";
		this.shownOutputID_ = "";
		this.command_ = "build";
		this.snapshotReady_ = false;
		this.draftLoaded_ = false;
		this.followInitial_ = false;
		/** @type {?FrontendCommandSelect} */
		this.commandSelect_ = null;
		this.queryResultKey_ = "";
		/** @type {!Map<string, !Draft>} */
		this.drafts_ = new Map();
		/** @type {!Map<string, string>} */
		this.outputIDs_ = new Map();
		/** @type {!Array<!Record>} */
		this.operations_ = [];
	}

	/** @override */
	createDom() {
		this.setElementInternal(
			soy.renderAsElement(bazelFrontend, {
				shortcutModifier: useCommandKey() ? "Command" : "Ctrl",
			}),
		);
	}

	/** @override */
	enterDocument() {
		super.enterDocument();
		this.getHandler().listen(this.field_("connect"), "click", () =>
			this.connect_(),
		);
		this.getHandler().listen(
			this.field_("frontend"),
			"input",
			(/** !events.BrowserEvent */ event) => {
				if (!(event.target instanceof HTMLElement)) return;
				const field = event.target.getAttribute("data-bf");
				if (field === "args" || field === "startup-args" || field === "invoke")
					this.drafts_.set(this.command_, this.readDraft_());
			},
		);
		this.getHandler().listen(
			this.field_("frontend"),
			"keydown",
			(/** !events.BrowserEvent */ event) => {
				const key = /** @type {!KeyboardEvent} */ (event.getBrowserEvent());
				const modifier = useCommandKey()
					? key.metaKey && !key.ctrlKey
					: key.ctrlKey && !key.metaKey;
				if (
					event.defaultPrevented ||
					key.isComposing ||
					key.repeat ||
					key.key !== "Enter" ||
					key.altKey ||
					key.shiftKey ||
					!modifier ||
					this.pending_ ||
					!this.canRun_
				)
					return;
				const button = this.field_("execute");
				if (!(button instanceof HTMLButtonElement) || button.disabled) return;
				event.preventDefault();
				button.click();
			},
		);
		this.getHandler().listen(
			this.field_("frontend"),
			"click",
			(/** !events.BrowserEvent */ event) => {
				if (!(event.target instanceof Element)) return;
				const button = event.target.closest("button");
				if (!(button instanceof HTMLButtonElement)) return;
				if (button === this.field_("execute") && this.canRun_) {
					const draft = this.readDraft_();
					try {
						const previous = this.prefills_.get(this.command_);
						void this.action_("/commands", {
							"command": this.command_,
							"args":
								previous && draft.args === previous["displayArgs"]
									? previous["args"]
									: parseArguments(draft.args, "arguments"),
							"startupArgs":
								previous && draft.startup === previous["displayStartup"]
									? previous["startupArgs"]
									: parseArguments(draft.startup, "startup arguments"),
							"invoke": this.command_ === "build" && draft.invoke,
						});
					} catch (/** @type {*} */ error) {
						this.setFeedback_(
							error instanceof Error
								? error.message
								: "Invalid command arguments.",
						);
					}
				} else if (button.hasAttribute("data-bf-operation")) {
					const id = button.getAttribute("data-bf-operation");
					const op = this.operations_.find((item) => item["id"] === id);
					if (!op) return;
					const action = button.getAttribute("data-bf-operation-action");
					if (action === "output") {
						this.outputIDs_.set(this.command_, String(id));
						this.renderHistory_();
					} else if (action === "cancel") {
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
		if (tail.length === 1 && ["frontends", "frontend"].includes(tail[0])) {
			this.prepareView_(tail[0] === "frontend", "");
			super.goHere(route.advance(1));
			this.connect_();
			return;
		}

		const validID = tail.length >= 2 && /^[a-f0-9]{32}$/.test(tail[1]);
		if (
			tail[0] !== "frontend" ||
			!validID ||
			(tail.length !== 2 && (tail.length !== 3 || !COMMANDS.includes(tail[2])))
		) {
			super.goDown(route);
			return;
		}
		const restart = tail[1] !== this.frontendID_ || !this.connection_;
		this.prepareView_(true, tail[1]);
		this.followInitial_ = tail.length === 2;
		this.switchCommand_(tail[2] || "build");
		const select = /** @type {!FrontendCommandSelect} */ (this.commandSelect_);
		select.go(route.advance(1));
		if (restart) this.connect_();
		else if (this.snapshotReady_) {
			this.renderCommand_();
			this.renderHistory_();
		}
	}

	/** @override @param {!Route} route */
	goHere(route) {
		this.prepareView_(false, "");
		super.goHere(route);
		this.connect_();
	}

	/** @override @return {!Element} */
	getContentElement() {
		return this.field_("command-mount");
	}

	/**
	 * @private
	 * @param {boolean} detail
	 * @param {string} id
	 */
	prepareView_(detail, id) {
		this.detail_ = detail;
		if (id !== this.frontendID_) {
			if (this.commandSelect_) {
				this.removeChild(this.commandSelect_, true);
				this.commandSelect_.dispose();
			}
			this.frontendID_ = id;
			this.commandSelect_ = id
				? new FrontendCommandSelect(id, this.dom_)
				: null;
			if (this.commandSelect_) this.addChild(this.commandSelect_, true);
			this.command_ = "build";
			this.draftLoaded_ = false;
			this.historyKey_ = this.queryResultKey_ = this.shownOutputID_ = "";
			this.drafts_.clear();
			this.prefills_.clear();
			this.outputIDs_.clear();
		}
		if (id) this.selected_ = id;
		this.field_("frontend-tab").setAttribute(
			"href",
			frontendPath(this.selected_),
		);
		this.setTab_("frontends", !detail);
		this.setTab_("frontend", detail);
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
		this.queryResultKey_ = "";
		this.feedback_ = "";
		this.snapshotReady_ = false;
		this.credential_ = frontendCredential();
		const configured = Boolean(this.credential_.token);
		this.getElement()
			?.querySelector('[data-bf="query-result"]')
			?.replaceChildren();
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
		this.field_("command-mount").hidden = true;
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
			const snapshot = await frontendRequest(
				path,
				connection.signal,
				undefined,
				this.credential_,
			);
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
			this.field_("command-mount").hidden = true;
			this.historyKey_ = "";
			this.listKey_ = this.summaryKey_ = "";
			const section = this.detail_ ? "summary" : "frontends";
			this.field_(section).replaceChildren(blank("Waiting for the backend."));
		} finally {
			if (!connection.signal.aborted)
				this.timer_ = window.setTimeout(
					() => void this.poll_(connection),
					this.detail_ ? 1000 : 2000,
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
		const previousLatest = this.operations_[0]?.["id"];
		this.operations_ = /** @type {!Array<!Record>} */ (
			frontend["operations"] || []
		);
		const latest = this.operations_[0];
		const lastCommand = operationCommand(latest);
		const active = activeState(stateName(latest?.["state"]));
		const follow =
			latest?.["id"] !== previousLatest &&
			COMMANDS.includes(lastCommand) &&
			(this.snapshotReady_ || (this.followInitial_ && active));
		this.snapshotReady_ = true;
		this.canRun_ = Boolean(frontend["online"]) && !active;
		this.field_("command-mount").hidden = false;
		if (follow) {
			this.outputIDs_.delete(lastCommand);
			if (lastCommand !== this.command_) {
				getApplication(this).setLocation([
					"tools",
					"bazel-frontend",
					"frontend",
					this.frontendID_,
					lastCommand,
				]);
				return;
			}
			if (!this.drafts_.has(lastCommand)) this.draftLoaded_ = false;
		}
		this.renderCommand_();
		this.renderHistory_();
	}

	/** @private @param {string} command */
	switchCommand_(command) {
		if (command === this.command_) return;
		this.draftLoaded_ = false;
		this.command_ = command;
		this.historyKey_ = this.queryResultKey_ = this.shownOutputID_ = "";
	}

	/**
	 * @private
	 * @return {!Draft}
	 */
	readDraft_() {
		return {
			args: /** @type {!HTMLTextAreaElement} */ (this.field_("args")).value,
			startup: /** @type {!HTMLTextAreaElement} */ (this.field_("startup-args"))
				.value,
			invoke: /** @type {!HTMLInputElement} */ (this.field_("invoke")).checked,
		};
	}

	/** @private */
	renderCommand_() {
		const command = this.command_;
		const args = /** @type {!HTMLTextAreaElement} */ (this.field_("args"));
		if (!this.draftLoaded_) {
			const latest = this.operations_.find(
				(item) => operationCommand(item) === command,
			);
			const previous = /** @type {!Record} */ (latest?.["command"] || {});
			const saved = this.drafts_.get(command);
			const draft = saved || {
				args: formatArguments(
					/** @type {!Array<string>} */ (previous["args"] || []),
				),
				startup: formatArguments(
					/** @type {!Array<string>} */ (previous["startupArgs"] || []),
				),
				invoke: Boolean(previous["invoke"]),
			};
			args.value = draft.args;
			/** @type {!HTMLTextAreaElement} */ (this.field_("startup-args")).value =
				draft.startup;
			/** @type {!HTMLInputElement} */ (this.field_("invoke")).checked =
				draft.invoke;
			if (!saved)
				this.prefills_.set(command, {
					"args": previous["args"] || [],
					"startupArgs": previous["startupArgs"] || [],
					"displayArgs": args.value,
					"displayStartup": /** @type {!HTMLTextAreaElement} */ (
						this.field_("startup-args")
					).value,
				});
			this.draftLoaded_ = true;
		}
		this.field_("command-status").textContent = this.feedback_;
		args.placeholder =
			command === "query"
				? `"deps(//path:target, 2)"`
				: command === "module-graph"
					? "Optional graph arguments"
					: "//path:target";
		this.field_("invoke-option").hidden = command !== "build";
		const execute = this.field_("execute");
		this.field_("execute-label").textContent =
			command === "module-graph"
				? "Run module graph"
				: String(command).charAt(0).toUpperCase() + command.slice(1);
		execute.toggleAttribute("disabled", !this.canRun_ || this.pending_);
	}

	/** @private */
	renderHistory_() {
		const operations = this.operations_.filter(
			(item) => operationCommand(item) === this.command_,
		);
		const outputID = this.outputIDs_.get(this.command_);
		const op =
			operations.find((item) => item["id"] === outputID) ||
			operations[0] ||
			null;
		const selected = op ? String(op["id"]) : "";
		const history = this.field_("history");
		history.hidden = false;
		const historyKey = JSON.stringify([
			this.command_,
			operations.map((item) => [
				item["id"],
				item["invocationId"],
				item["state"],
				item["startedAtMs"],
			]),
			this.canRun_,
			selected,
		]);
		if (historyKey !== this.historyKey_) {
			history.replaceChildren(
				createDom("h2", { "class": "h3 mb-3" }, "Command history"),
				operations.length
					? frontendTable(
							"Command history",
							"bf-history-table",
							["Status", "Invocation", "Command", "Started", "Actions"],
							operations.map((item) =>
								operationRow(item, this.canRun_, item["id"] === selected),
							),
						)
					: blank("No commands have run on this frontend."),
			);
			this.historyKey_ = historyKey;
		}
		this.field_("output-section").hidden = !op;
		this.renderStructuredResult_(op);
		if (!op) return;
		const output = this.field_("output");
		const diagnostics = outputText(op);
		const isModuleGraph = this.command_ === "module-graph";
		const stderrLabel = this.field_("stderr-label");
		stderrLabel.hidden = !isModuleGraph || !diagnostics;
		if (isModuleGraph) {
			const result = this.field_("query-result");
			if (output.nextElementSibling !== result)
				result.before(stderrLabel, output);
		}
		const state = stateName(op["state"]);
		const status = this.field_("output-status");
		const command = this.field_("output-command");
		const label = commandLine(op);
		command.textContent = label;
		command.title = label;
		const exit =
			isModuleGraph && state === "failed" && typeof op["exitCode"] === "number"
				? " · Exit " + String(op["exitCode"])
				: "";
		status.textContent = state === "running" ? "Live" : state + exit;
		status.className =
			state === "running"
				? "Label Label--success"
				: state === "failed"
					? "Label Label--danger"
					: "Label";
		const text =
			diagnostics ||
			(activeState(state) ? "Waiting for command output…" : "No output.");
		output.hidden =
			Boolean(op["queryResultAvailable"] || op["moduleGraphAvailable"]) &&
			!diagnostics;
		if (output.textContent !== text || this.shownOutputID_ !== selected) {
			const follow =
				this.shownOutputID_ !== selected ||
				output.scrollHeight - output.scrollTop - output.clientHeight <= 24;
			output.textContent = text;
			if (follow) output.scrollTop = output.scrollHeight;
			this.shownOutputID_ = selected;
		}
	}

	/** @private @param {?Record} op */
	renderStructuredResult_(op) {
		const result = this.field_("query-result");
		const isModuleGraph = this.command_ === "module-graph";
		const available = isModuleGraph
			? Boolean(op?.["moduleGraphAvailable"])
			: this.command_ === "query" && Boolean(op?.["queryResultAvailable"]);
		const error =
			this.command_ === "query" ? String(op?.["queryResultError"] || "") : "";
		const id = String(op?.["id"] || "");
		const key = error ? id + ":" + error : available ? id : "";
		if (this.queryResultKey_ === key) return;
		this.queryResultKey_ = key;
		this.resultRequest_++;
		result.hidden = !key;
		result.replaceChildren();
		if (error) result.append(blank(error));
		else if (available && this.connection_) {
			result.append(
				blank(
					isModuleGraph ? "Loading module graph…" : "Loading query results…",
				),
			);
			void this.loadStructuredResult_(id, isModuleGraph, this.connection_);
		}
	}

	/**
	 * @private
	 * @param {string} id
	 * @param {boolean} isModuleGraph
	 * @param {!AbortController} connection
	 */
	async loadStructuredResult_(id, isModuleGraph, connection) {
		const result = this.field_("query-result");
		const request = ++this.resultRequest_;
		try {
			const response = await frontendResponse(
				"/" +
					encodeURIComponent(this.frontendID_) +
					"/commands/" +
					encodeURIComponent(id) +
					(isModuleGraph ? "/module-graph" : "/query-result"),
				connection.signal,
				undefined,
				this.credential_,
			);
			const output = isModuleGraph
				? await response.json().catch(() => {
						throw new Error("Could not parse Module Graph stdout as JSON.");
					})
				: new Uint8Array(await response.arrayBuffer());
			if (
				!connection.signal.aborted &&
				this.resultRequest_ === request &&
				this.queryResultKey_ === id
			)
				result.replaceChildren(
					isModuleGraph
						? moduleGraph(output)
						: queryTargetList(/** @type {!Uint8Array} */ (output)),
				);
		} catch (/** @type {*} */ error) {
			if (
				!connection.signal.aborted &&
				this.resultRequest_ === request &&
				this.queryResultKey_ === id
			)
				result.replaceChildren(
					blank(
						error instanceof Error
							? error.message
							: "Could not load command output.",
					),
				);
			if (
				connection.signal.aborted ||
				this.resultRequest_ !== request ||
				this.queryResultKey_ !== id
			)
				return;
			const retry = dom.createDom(
				"button",
				{ "type": "button", "class": "btn btn-sm" },
				"Retry download",
			);
			retry.addEventListener("click", () => {
				if (retry.parentNode !== result) return;
				retry.disabled = true;
				void this.loadStructuredResult_(id, isModuleGraph, connection);
			});
			result.append(retry);
		}
	}

	/** @private @param {string} message */
	setFeedback_(message) {
		this.feedback_ = message;
		const status = this.getElement()?.querySelector(
			'[data-bf="command-status"]',
		);
		if (status) status.textContent = message;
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
		this.setFeedback_("Sending…");
		try {
			await frontendRequest(
				"/" + encodeURIComponent(this.frontendID_) + path,
				connection.signal,
				body,
				this.credential_,
			);
			if (!connection.signal.aborted) {
				this.canRun_ = false;
				this.setFeedback_(
					path.endsWith("/cancel")
						? "Cancellation requested."
						: "Command queued.",
				);
			}
		} catch (/** @type {*} */ error) {
			if (!connection.signal.aborted)
				this.setFeedback_(
					error instanceof Error ? error.message : "Command request failed.",
				);
		} finally {
			if (!connection.signal.aborted) this.pending_ = false;
		}
	}
}

exports = { BazelFrontendComponent, frontendRequest };
