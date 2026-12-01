/** @fileoverview Scheduler action metrics for a single Bazel invocation. */
goog.module("bcrfrontend.InvocationExecution");

const { createDom } = goog.require("goog.dom");
const { formatBytes, formatElapsed, groupRate } = goog.require(
	"bcrfrontend.invocationFormat",
);
const { openExecutionIrohBackend } = goog.require(
	"bcrfrontend.invocationTransport",
);
const { ToolSetting, toolSetting, readToolCredential, schedulerOrigin } =
	goog.require("bcrfrontend.toolSettings");

/** @typedef {!Object<string, *>} */
let Record;

/** @typedef {{
 *   id: string, pool: string, worker: string, digest: string, start: number, elapsed: number,
 *   phases: ?Array<number>, input: ?number, output: ?number, cached: ?number, outcome: string
 * }} */
let Action;

/** @typedef {{input: number, output: number, cached: number, cacheInput: number,
 *   measuredInput: number, measuredOutput: number, measuredCache: number, elapsed: number, count: number}} */
let Totals;

const PHASES = ["Input fetch", "Execution", "Output upload"];
const POLL_MS = 5000;

/**
 * @param {*} value
 * @return {?number}
 */
function numberField(value) {
	if (value === undefined || value === null || value === "") return null;
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? number : null;
}

/**
 * @param {?number} bytes
 * @return {string}
 */
function bytesText(bytes) {
	return bytes === null ? "—" : formatBytes(bytes);
}

/**
 * @param {!Record} record
 * @return {?Action}
 */
function actionFrom(record) {
	if (!record["workerId"] || record["cachedResult"]) return null;
	const start = Date.parse(String(record["startedAt"] || ""));
	const finish = Date.parse(String(record["finishedAt"] || ""));
	if (!Number.isFinite(start) || !Number.isFinite(finish) || finish < start)
		return null;
	const metrics = /** @type {?Record} */ (record["workerMetrics"] || null);
	/** @type {?Array<number>} */ const phases = metrics
		? [
				numberField(metrics["inputFetchMillis"]) ?? 0,
				numberField(metrics["executionMillis"]) ?? 0,
				numberField(metrics["outputUploadMillis"]) ?? 0,
			]
		: null;
	const duration = phases ? phases[0] + phases[1] + phases[2] : finish - start;
	const digest = /** @type {?Record} */ (record["actionDigest"] || null);
	const code = String(record["executionCode"] || "OK");
	const exit = Number(record["exitCode"] || 0);
	return {
		id: String(record["operationName"] || "").replace(/^operations\//, ""),
		pool: String(record["poolId"] || ""),
		worker: String(record["workerId"]),
		digest: String(digest?.["hash"] || ""),
		start,
		elapsed: duration,
		phases,
		input: numberField(metrics?.["inputBytes"]),
		output: numberField(metrics?.["outputBytes"]),
		cached: numberField(metrics?.["cachedInputBytes"]),
		outcome:
			code !== "OK" && code !== "0"
				? code
				: exit
					? "Exit " + exit
					: "Succeeded",
	};
}

/** @return {!Totals} */
function totals() {
	return {
		input: 0,
		output: 0,
		cached: 0,
		cacheInput: 0,
		measuredInput: 0,
		measuredOutput: 0,
		measuredCache: 0,
		elapsed: 0,
		count: 0,
	};
}

/**
 * @param {!Totals} target
 * @param {!Action} action
 */
function addAction(target, action) {
	target.count++;
	target.elapsed += action.elapsed;
	if (action.input !== null) {
		target.input += action.input;
		target.measuredInput++;
	}
	if (action.output !== null) {
		target.output += action.output;
		target.measuredOutput++;
	}
	if (action.cached !== null && action.input !== null) {
		target.cached += action.cached;
		target.cacheInput += action.input;
		target.measuredCache++;
	}
}

/**
 * @param {!Totals} stats
 * @return {!Array<string>}
 */
function totalsCells(stats) {
	return [
		stats.count.toLocaleString(),
		formatElapsed(stats.elapsed),
		stats.measuredInput ? formatBytes(stats.input) : "—",
		stats.measuredOutput ? formatBytes(stats.output) : "—",
		groupRate(stats.cached, stats.cacheInput),
	];
}

/**
 * @param {!Action} action
 * @return {string}
 */
function actionPath(action) {
	return (
		"/tools/remote-execution/pools/" +
		encodeURIComponent(action.pool) +
		"/operations/" +
		encodeURIComponent(action.id)
	);
}

/**
 * @param {!Action} action
 * @return {string}
 */
function actionDetails(action) {
	const rate =
		action.input && action.cached !== null
			? groupRate(action.cached, action.input)
			: "—";
	return [
		action.outcome,
		formatElapsed(action.elapsed) + " elapsed",
		bytesText(action.input) + " input",
		bytesText(action.output) + " output",
		rate + " local cache hit rate",
		...(action.phases
			? action.phases.map(
					(phase, index) => PHASES[index] + " " + formatElapsed(phase),
				)
			: ["Phase timing unavailable"]),
	].join(" · ");
}

/**
 * @param {!Record} operation
 * @return {!Array<!Array<string>>}
 */
function workerMeasurements(operation) {
	const action = actionFrom(operation);
	if (!action) return [];
	const rate =
		action.cached !== null && action.input
			? groupRate(action.cached, action.input)
			: "—";
	const rows = [
		["Worker elapsed", formatElapsed(action.elapsed)],
		["Input files", bytesText(action.input)],
		["Output files", bytesText(action.output)],
		["Worker local cache hit rate", rate],
	];
	if (action.phases) {
		for (let index = 0; index < PHASES.length; index++)
			rows.push([PHASES[index], formatElapsed(action.phases[index])]);
	}
	return rows;
}

class InvocationExecution {
	/**
	 * @param {!HTMLElement} panel
	 * @param {!HTMLElement} tab
	 */
	constructor(panel, tab) {
		/** @private @const */ this.panel_ = panel;
		/** @private @const */ this.tab_ = tab;
		/** @private @type {?AbortController} */ this.connection_ = null;
		/** @private */ this.timer_ = 0;
		/** @private */ this.key_ = "";
		/** @private */ this.start_ = 0;
		/** @private */ this.end_ = 1;
		/** @private @type {?HTMLElement} */ this.playhead_ = null;
		/** @private @type {?number} */ this.position_ = null;
	}

	stop() {
		clearTimeout(this.timer_);
		this.connection_?.abort();
		this.connection_ = null;
	}

	reset() {
		this.stop();
		this.key_ = "";
		this.position_ = null;
		this.playhead_ = null;
		this.tab_.hidden = true;
		this.panel_.replaceChildren();
	}

	/**
	 * @param {string} id
	 * @param {function():?{start: number, end: number, ended: boolean}} clockWindow
	 * @param {function():void} reveal
	 */
	follow(id, clockWindow, reveal) {
		this.reset();
		const address = toolSetting(ToolSetting.REMOTE_EXECUTION_SCHEDULER);
		const iroh = address.startsWith("bcr-iroh-v1:");
		const token = iroh
			? ""
			: readToolCredential(ToolSetting.REMOTE_EXECUTION_VIEWER_TOKEN, address);
		if (!iroh && !token) return;
		const connection = new AbortController();
		const signal = connection.signal;
		this.connection_ = connection;
		let endedChecks = 0;
		const refresh = async () => {
			try {
				const records = await this.read_(address, token, id, signal);
				if (signal.aborted) return;
				const clock = clockWindow();
				const key = JSON.stringify([
					records,
					clock?.start,
					clock?.ended ? clock.end : null,
				]);
				if (this.key_ !== key) {
					this.key_ = key;
					const actions = /** @type {!Array<!Action>} */ ([]);
					for (const record of records) {
						const action = actionFrom(record);
						if (action) actions.push(action);
					}
					if (actions.length) {
						const hidden = this.tab_.hidden;
						this.render_(actions, clock);
						if (hidden) reveal();
					}
				}
				if (clock?.ended) endedChecks++;
				else endedChecks = 0;
			} catch (_error) {
				// Older schedulers and viewers can lack this endpoint.
				if (clockWindow()?.ended) endedChecks++;
			}
			if (!signal.aborted && endedChecks < 3)
				this.timer_ = setTimeout(refresh, POLL_MS);
		};
		void refresh();
	}

	/**
	 * @private
	 * @param {string} address
	 * @param {string} token
	 * @param {string} id
	 * @param {!AbortSignal} signal
	 * @return {!Promise<!Array<!Record>>}
	 */
	async read_(address, token, id, signal) {
		const origin = token ? schedulerOrigin(address) : "";
		const request = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
		const iroh = origin ? null : await openExecutionIrohBackend(address);
		const close = () => iroh?.close();
		request.addEventListener("abort", close, { once: true });
		/** @type {!Array<!Record>} */ const records = [];
		/** @type {!Set<string>} */ const seen = new Set();
		let cursor = "";
		try {
			do {
				request.throwIfAborted();
				const path =
					"/invocations/" +
					encodeURIComponent(id) +
					"/actions?page_size=200" +
					(cursor ? "&page_token=" + encodeURIComponent(cursor) : "");
				/** @type {!Record} */ let data;
				if (iroh) {
					data = await iroh.read(path);
				} else {
					const response = await fetch(
						origin + "/api/remote-execution" + path,
						{
							"signal": request,
							"headers": { "Authorization": "Bearer " + token },
							"credentials": "omit",
							"redirect": "error",
							"cache": "no-store",
						},
					);
					if (!response.ok)
						throw new Error("Scheduler HTTP " + response.status);
					data = /** @type {!Record} */ (await response.json());
				}
				records.push(
					.../** @type {!Array<!Record>} */ (data["operations"] || []),
				);
				cursor = String(data["nextPageToken"] || "");
				if (seen.has(cursor)) throw new Error("Repeated scheduler page token.");
				seen.add(cursor);
			} while (cursor);
			return records;
		} finally {
			request.removeEventListener("abort", close);
			close();
		}
	}

	/** @param {?number} at */
	seek(at) {
		this.position_ = at;
		if (!this.playhead_) return;
		this.playhead_.hidden = at === null;
		if (at !== null) this.playhead_.style.left = this.offset_(at) + "%";
	}

	/**
	 * @private
	 * @param {number} time
	 * @return {number}
	 */
	offset_(time) {
		return (100 * (time - this.start_)) / (this.end_ - this.start_);
	}

	/**
	 * @private
	 * @param {!Array<!Action>} actions
	 * @param {?{start: number, end: number, ended: boolean}} clock
	 */
	render_(actions, clock) {
		actions.sort((a, b) => a.start - b.start || a.elapsed - b.elapsed);
		this.start_ = Math.min(clock?.start ?? actions[0].start, actions[0].start);
		this.end_ = Math.max(this.start_ + 1, clock?.end ?? 0);
		const total = totals();
		/** @type {!Map<string, {worker: string, summary: !Totals, actions: !Array<!Action>}>} */
		const groups = new Map();
		for (const action of actions) {
			this.end_ = Math.max(this.end_, action.start + action.elapsed);
			const key = action.pool + "/" + action.worker;
			if (!groups.has(key))
				groups.set(key, {
					worker: action.worker,
					summary: totals(),
					actions: [],
				});
			const group = groups.get(key);
			group.actions.push(action);
			addAction(group.summary, action);
			addAction(total, action);
		}
		const header = createDom("tr");
		/** @type {!Array<string>} */ const columns = [
			"Worker",
			"Actions",
			"Action time",
			"Input",
			"Output",
			"Local cache",
		];
		for (const label of columns)
			header.append(createDom("th", { "scope": "col" }, label));
		const body = createDom("tbody");
		for (const group of groups.values())
			body.append(this.summaryRow_(group.worker, group.summary));
		body.prepend(this.summaryRow_("All workers", total));
		const table = createDom(
			"table",
			{
				"class": "bes-execution-totals",
				"aria-label": "Remote action totals by worker",
			},
			createDom("thead", null, header),
			body,
		);
		const note = createDom(
			"p",
			"text-small color-fg-muted",
			"Cache rate is the share of input file bytes served by the worker’s local cache. Totals include reported measurements. Dashes indicate unavailable measurements or no input bytes.",
		);
		const legend = createDom("div", "bes-execution-legend text-small");
		for (let index = 0; index < PHASES.length; index++)
			legend.append(
				createDom("span", "bes-execution-phase-" + index, PHASES[index]),
			);
		legend.append(
			createDom("span", "bes-execution-phase-unknown", "Timing unavailable"),
		);
		const details = createDom(
			"p",
			{ "class": "bes-execution-detail text-small", "aria-live": "polite" },
			"Focus or hover over an action for details.",
		);
		const plot = createDom("div", {
			"class": "bes-execution-plot",
			"aria-label": "Remote action timeline",
		});
		const axis = createDom("div", "bes-execution-axis");
		const span = this.end_ - this.start_;
		const exponent = 10 ** Math.floor(Math.log10(span / 7));
		/** @type {!Array<number>} */ const steps = [1, 2, 5, 10];
		const step = (steps.find((n) => n * exponent >= span / 7) || 10) * exponent;
		for (let at = 0; at < span; at += step) {
			const offset = at + this.start_ - (clock?.start ?? this.start_);
			const tick = createDom(
				"span",
				null,
				(offset < 0 ? "−" : "") + formatElapsed(Math.abs(offset)),
			);
			tick.style.left = (at / span) * 100 + "%";
			axis.append(tick);
		}
		plot.append(axis);
		for (const group of groups.values()) {
			const heading = createDom("h3", "text-small mb-0", group.worker);
			heading.title = group.actions[0].pool;
			plot.append(heading);
			/** @type {!Array<{end: number, node: !Element}>} */ const lanes = [];
			for (const action of group.actions) {
				let lane = lanes.find((candidate) => candidate.end <= action.start);
				if (!lane) {
					lane = { end: 0, node: createDom("div", "bes-execution-lane") };
					lanes.push(lane);
					plot.append(lane.node);
				}
				lane.end = action.start + action.elapsed;
				lane.node.append(this.bar_(action, details));
			}
		}
		const playhead = /** @type {!HTMLElement} */ (
			createDom("div", {
				"class": "bes-execution-playhead",
				"aria-hidden": "true",
			})
		);
		this.playhead_ = playhead;
		plot.append(playhead);
		this.panel_.replaceChildren(table, note, legend, details, plot);
		this.tab_.hidden = false;
		this.seek(this.position_);
	}

	/**
	 * @private
	 * @param {string} name
	 * @param {!Totals} stats
	 * @return {!Element}
	 */
	summaryRow_(name, stats) {
		const row = createDom(
			"tr",
			null,
			createDom("th", { "scope": "row", "title": name }, name),
		);
		for (const value of totalsCells(stats))
			row.append(createDom("td", null, value));
		return row;
	}

	/**
	 * @private
	 * @param {!Action} action
	 * @param {!Element} detail
	 * @return {!Element}
	 */
	bar_(action, detail) {
		const title =
			(action.digest.slice(0, 12) || action.id) + " · " + actionDetails(action);
		const ratio =
			action.input && action.cached !== null
				? Math.min(1, action.cached / action.input)
				: null;
		const bar = createDom("a", {
			"class": "bes-execution-bar",
			"href": actionPath(action),
			"title": title,
			"aria-label": title,
		});
		bar.style.left = this.offset_(action.start) + "%";
		bar.style.width =
			"max(2px, " + this.offset_(this.start_ + action.elapsed) + "%)";
		bar.style.top = "calc(50% - " + 14 * (ratio ?? 0.5) + "px)";
		if (action.outcome !== "Succeeded")
			bar.classList.add("bes-execution-failed");
		if (!action.phases || !action.elapsed)
			bar.append(createDom("span", "bes-execution-phase-unknown"));
		else
			for (let index = 0; index < action.phases.length; index++) {
				const phase = createDom("span", "bes-execution-phase-" + index);
				phase.style.setProperty("flex-grow", String(action.phases[index]));
				bar.append(phase);
			}
		if (ratio === null) bar.classList.add("bes-execution-cache-unknown");
		bar.addEventListener("focus", () => {
			detail.textContent = title;
		});
		bar.addEventListener("pointerenter", () => {
			detail.textContent = title;
		});
		return bar;
	}
}

exports = { InvocationExecution, workerMeasurements };
