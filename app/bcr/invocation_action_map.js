/** @fileoverview Radial action dependencies for a captured invocation. */
goog.module("bcrfrontend.InvocationActionMap");

const ActionQuery = goog.require("bcrfrontend.ActionQuery");
const ExecutionLog = goog.require("bcrfrontend.ExecutionLog");
const { mnemonicColor } = goog.require("bcrfrontend.actionColors");
const BuildFile = goog.requireType("proto.build_event_stream.File");
const NamedSetOfFiles = goog.requireType(
	"proto.build_event_stream.NamedSetOfFiles",
);
const TargetComplete = goog.requireType(
	"proto.build_event_stream.TargetComplete",
);
const { topologicalRanks } = goog.require("bcrfrontend.rankedGraph");
const { InvocationProgress, FrontierMark } = goog.require(
	"bcrfrontend.invocationEvents",
);
const { invocationOutputPath, timestampMillis } = goog.require(
	"bcrfrontend.invocationFormat",
);
const { Completion, invocationReceipt, invocationWindow, timeTickIntervals } =
	goog.require("bcrfrontend.invocationReplay");

const TAU = Math.PI * 2;
const RANK_GAP = 54;
const NODE_SPACING = 21;

/** @typedef {{label: string, mnemonic: string, output: string, color: string, inputs: !Array<number>, status: string, timing: ?number, spawnStart: ?number, spawnEnd: ?number, actionStart: ?number, actionEnd: ?number, observedEnd: ?number}} */
let ActionNode;

/** @typedef {{label: string, action: ?ActionNode, parent: number, depth: number, x: number, y: number, vx: number, vy: number, preferredRadius: number, degree: number}} */
let Mark;
/** @typedef {{action: !ActionNode, start: number, end: number, angle: number, targetAngle: number, index: number, nodeIndex: number, estimated: boolean}} */
let TimedAction;
/** @typedef {{producer: !TimedAction, consumer: !TimedAction}} */
let TimedDependency;
/** @typedef {{number: number, color: string}} */
let UntimedStep;
/** @typedef {{before: !TimedAction, after: ?TimedAction, steps: !Array<!UntimedStep>}} */
let UntimedRun;

/** @typedef {{at: number, duration: ?number, mnemonic: string, label: string, output: string, status: string, estimated: boolean, color: string}} */
let SpiralTick;
/**
 * @param {!Array<!SpiralTick>} ticks
 * @param {number} at
 * @param {boolean=} after
 * @return {number}
 */
function spiralTickIndex(ticks, at, after = false) {
	let start = 0;
	let end = ticks.length;
	while (start < end) {
		const middle = (start + end) >>> 1;
		const time = ticks[middle].at;
		if (time < at || (after && time === at)) start = middle + 1;
		else end = middle;
	}
	return start;
}

/** @typedef {{tick: !SpiralTick, x: number, y: number, dx: number, dy: number}} */
let SpiralMark;

const SPIRAL_INSET = 38;
const SPIRAL_PITCH = Math.log(2.4) / TAU;
const SPIRAL_NORMAL_OFFSET = Math.atan(SPIRAL_PITCH);
const SPIRAL_CLOCK_RADIUS = SPIRAL_INSET - 8;
const SPIRAL_HELP =
	"Time starts at the outside. Hover a completion tick for timing. The center hand makes one turn per build second.";
const TIMELINE_INSET = 19;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const PATH_ANGLE = -Math.PI / 2;
const PATH_CLEARANCE = 0.3;
const CLOCK_ROTATION_FRAMES = 6;
const SPOKE_ROTATION_FRAMES = 17;

/**
 * @param {number} difference
 * @return {number}
 */
function signedAngle(difference) {
	return Math.atan2(Math.sin(difference), Math.cos(difference));
}

/**
 * @param {number} ms
 * @return {string}
 */
function timeLabel(ms) {
	return ms < 1000
		? Math.round(ms) + " ms"
		: Number((ms / 1000).toFixed(2)) + " s";
}

/**
 * @param {number} elapsed
 * @param {number} time
 * @param {number} scale
 * @return {number}
 */
function timelineRadius(elapsed, time, scale) {
	return TIMELINE_INSET + Math.max(0, elapsed - time) * scale;
}

/**
 * @param {number} startRadius
 * @param {number} elapsed
 * @param {number} end
 * @param {number} scale
 * @return {number}
 */
function timelineEndRadius(startRadius, elapsed, end, scale) {
	// Keep instantaneous actions visible as short ticks outside the center dot.
	return Math.min(startRadius - 1, timelineRadius(elapsed, end, scale));
}

/**
 * Trace a dependency from the producer’s finish to the consumer’s start.
 * @param {!CanvasRenderingContext2D} ctx
 * @param {!Path2D} heads
 * @param {!TimedAction} producer
 * @param {!TimedAction} consumer
 * @param {number} from
 * @param {number} to
 */
function traceTimelineEdge(ctx, heads, producer, consumer, from, to) {
	const middle = (from + to) / 2;
	const ax = Math.cos(producer.angle);
	const ay = Math.sin(producer.angle);
	const bx = Math.cos(consumer.angle);
	const by = Math.sin(consumer.angle);
	const x = bx * to;
	const y = by * to;
	const startX = ax * from;
	const startY = ay * from;
	const gap = Math.hypot(x - startX, y - startY);
	let c1x = ax * middle;
	let c1y = ay * middle;
	let c2x = bx * middle;
	let c2y = by * middle;
	let arrowRoom = gap;
	const sameSpoke = ax * bx + ay * by > 0.998;
	if (gap < 20 || sameSpoke) {
		// Route beside the spoke when actions meet or their timing lines
		// overlap. The endpoints remain at their original times.
		const bend = gap < 20 ? 14 : 10;
		const loop = Math.max(0, 7 - gap);
		c1x = (2 * startX + x) / 3 - ay * bend + ax * loop;
		c1y = (2 * startY + y) / 3 + ax * bend + ay * loop;
		c2x = (startX + 2 * x) / 3 - ay * bend - bx * loop;
		c2y = (startY + 2 * y) / 3 + ax * bend - by * loop;
		arrowRoom = Math.max(gap, bend);
	}
	ctx.moveTo(startX, startY);
	ctx.bezierCurveTo(c1x, c1y, c2x, c2y, x, y);

	// Follow the end tangent, or the preceding control point when the
	// second control point coincides with the tip at equal radii.
	let dx = x - c2x;
	let dy = y - c2y;
	if (Math.hypot(dx, dy) < 0.5) {
		dx = x - c1x;
		dy = y - c1y;
	}
	const magnitude = Math.hypot(dx, dy);
	if (magnitude < 0.5) return;
	const ux = dx / magnitude;
	const uy = dy / magnitude;
	const tipX = x - 2 * ux;
	const tipY = y - 2 * uy;
	const length = Math.min(7, arrowRoom * 0.55);
	const halfWidth = length * 0.39;
	const baseX = tipX - ux * length;
	const baseY = tipY - uy * length;
	heads.moveTo(tipX, tipY);
	heads.lineTo(baseX - uy * halfWidth, baseY + ux * halfWidth);
	heads.lineTo(baseX + uy * halfWidth, baseY - ux * halfWidth);
	heads.closePath();
}

/**
 * Longest chain by measured action duration. Only chronologically compatible
 * edges can share a spoke without overlapping their action intervals.
 * @param {!Array<!TimedAction>} actions
 * @param {!Array<!TimedDependency>} dependencies
 * @return {{critical: number, previous: !Int32Array}}
 */
function timelinePaths(actions, dependencies) {
	/** @type {!Array<!Array<number>>} */
	const consumers = actions.map(() => []);
	for (const { producer, consumer } of dependencies) {
		if (producer.index < consumer.index && producer.end <= consumer.start)
			consumers[producer.index].push(consumer.index);
	}
	/** @type {!Array<number>} */ const durations = actions.map(
		({ start, end }) => end - start,
	);
	const upstream = durations.slice();
	const previous = new Int32Array(actions.length).fill(-1);
	let critical = -1;
	for (let index = 0; index < actions.length; index++) {
		if (critical < 0 || upstream[index] >= upstream[critical]) critical = index;
		for (const child of consumers[index]) {
			const duration = upstream[index] + durations[child];
			if (duration < upstream[child]) continue;
			upstream[child] = duration;
			previous[child] = index;
		}
	}
	return { critical, previous };
}

/**
 * Settle angles while preserving the two elapsed-time radii of each action.
 * @param {!Array<!TimedAction>} actions
 * @param {!Array<!TimedDependency>} dependencies
 * @param {!Set<number>} pinned
 * @param {number} elapsed
 */
function settleTimeline(actions, dependencies, pinned, elapsed) {
	const count = actions.length;
	if (count < 2) return;
	const angles = new Float64Array(count);
	const initial = new Float64Array(count);
	const degree = new Float64Array(count);
	const force = new Float64Array(count);
	/** @type {!Array<number>} */ const order = [];
	for (const action of actions) {
		const angle = ((action.targetAngle % TAU) + TAU) % TAU;
		angles[action.index] = initial[action.index] = angle;
		order.push(action.index);
	}
	// Normalize to a reference radius so zooming never changes the layout.
	const referenceRadius = 220;
	/**
	 * @param {number} time
	 * @return {number}
	 */
	const radiusAt = (time) =>
		timelineRadius(elapsed, time, referenceRadius / elapsed) /
		(TIMELINE_INSET + referenceRadius);
	/** @type {!Array<{from: number, to: number, weight: number}>} */
	const springs = dependencies.map(({ producer, consumer }) => {
		const from = producer.index;
		const to = consumer.index;
		const weight = radiusAt(producer.end) * radiusAt(consumer.start);
		degree[from] += weight;
		degree[to] += weight;
		return { from, to, weight };
	});
	const iterations = Math.min(72, Math.max(12, Math.floor(180000 / count)));
	const nearTime = elapsed * 0.025;
	for (let iteration = 0; iteration < iterations; iteration++) {
		force.fill(0);
		for (const { from, to, weight } of springs) {
			// Angular derivative of squared distance between the connected tips.
			const pull = Math.sin(angles[to] - angles[from]) * weight;
			force[from] += pull;
			force[to] -= pull;
		}
		for (let index = 0; index < count; index++) {
			force[index] =
				force[index] / Math.max(0.12, degree[index]) +
				0.018 * Math.sin(initial[index] - angles[index]);
		}

		order.sort((a, b) => angles[a] - angles[b]);
		for (let i = 0; i < count; i++) {
			const a = order[i];
			for (let offset = 1; offset <= Math.min(10, count - 1); offset++) {
				const j = (i + offset) % count;
				const b = order[j];
				const gap = angles[b] - angles[a] + (j <= i ? TAU : 0);
				if (gap >= 0.27) break;
				const sharedStart = Math.max(actions[a].start, actions[b].start);
				const timeGap = sharedStart - Math.min(actions[a].end, actions[b].end);
				if (timeGap >= nearTime) continue;
				const spacing = Math.min(
					0.27,
					11 / (radiusAt(sharedStart) * referenceRadius),
				);
				const push =
					3.1 *
					Math.max(0, spacing - gap) *
					(1 - Math.max(0, timeGap) / nearTime);
				force[a] -= push;
				force[b] += push;
			}
		}

		const step = 0.23 * (1 - (0.7 * iteration) / iterations);
		for (let index = 0; index < count; index++) {
			if (pinned.has(index)) continue;
			const turn = Math.max(-0.16, Math.min(0.16, force[index] * step));
			const angle = angles[index] + turn;
			const distance = signedAngle(angle - PATH_ANGLE);
			// Reserve the selected spoke for the path. A predecessor can still
			// pull toward its consumer, but it must settle off the spoke.
			const settled =
				Math.abs(distance) < PATH_CLEARANCE
					? PATH_ANGLE + (distance < 0 ? -PATH_CLEARANCE : PATH_CLEARANCE)
					: angle;
			angles[index] = (settled + TAU) % TAU;
		}
	}
	for (const action of actions) {
		if (!pinned.has(action.index)) action.targetAngle = angles[action.index];
	}
}

/**
 * Pick a downstream chain ending at an output sink. Keep untimed actions in
 * the chain so gaps in telemetry don't break a real artifact dependency.
 * @param {!Array<!ActionNode>} nodes
 * @param {!Map<number, !TimedAction>} timed
 * @param {!Set<number>} goals
 * @return {!Int32Array}
 */
function completionPaths(nodes, timed, goals) {
	/** @type {!Array<!Array<number>>} */
	const consumers = nodes.map(() => []);
	nodes.forEach((node, index) => {
		for (const producer of node.inputs) consumers[producer].push(index);
	});
	const next = new Int32Array(nodes.length).fill(-1);
	const ranks = topologicalRanks(
		nodes.map((node) => node.inputs.length),
		consumers,
	);
	if (!ranks) return next;
	/** @type {!Array<number>} */
	const order = nodes.map((_node, index) => index);
	order.sort((a, b) => ranks[b] - ranks[a]);
	const score = new Float64Array(nodes.length);
	const steps = new Uint32Array(nodes.length);
	const reachesGoal = new Uint8Array(nodes.length);
	for (const index of order) {
		const goal = goals.has(index);
		let best = -1;
		for (const consumer of consumers[index]) {
			if (goal && !reachesGoal[consumer]) continue;
			if (
				best < 0 ||
				reachesGoal[consumer] > reachesGoal[best] ||
				(reachesGoal[consumer] === reachesGoal[best] &&
					(score[consumer] > score[best] ||
						(score[consumer] === score[best] && steps[consumer] > steps[best])))
			)
				best = consumer;
		}
		reachesGoal[index] = goal || (best >= 0 && reachesGoal[best]) ? 1 : 0;
		const timing = timed.get(index);
		const duration = timing ? timing.end - timing.start : 0;
		next[index] = best;
		score[index] = duration + (best < 0 ? 0 : score[best]);
		steps[index] = 1 + (best < 0 ? 0 : steps[best]);
	}
	return next;
}

class InvocationActionMap {
	/**
	 * @param {!HTMLCanvasElement} canvas
	 * @param {!HTMLElement} detail
	 * @param {!HTMLElement} tooltip
	 * @param {!HTMLElement} pathPanel
	 */
	constructor(canvas, detail, tooltip, pathPanel) {
		/** @private @const */ this.canvas_ = canvas;
		/** @private @const */ this.detail_ = detail;
		/** @private @const */ this.tooltip_ = tooltip;
		/** @private @const */ this.pathPanel_ = pathPanel;
		/** @private @type {!Map<number, !TimedAction>} */ this.timedNodes_ =
			new Map();
		/** @private @type {!Int32Array} */ this.completionNext_ = new Int32Array(
			0,
		);
		/** @private */ this.clockTurn_ = 0;

		/** @private @type {?TimedAction} */ this.hovered_ = null;
		/** @private @type {!Array<!ActionNode>} */ this.nodes_ = [];
		/** @private @type {!Map<string, !Array<number>>} */ this.outputs_ =
			new Map();
		/** @private @type {!Map<string,number>} */ this.completedTargets_ =
			new Map();
		/** @private @type {!Set<string>} */ this.expanded_ = new Set();
		/** @private @type {!Map<string, !NamedSetOfFiles>} */ this.outputSets_ =
			new Map();
		/** @private @type {!Map<string, !TargetComplete>} */ this.targetOutputs_ =
			new Map();
		/** @private @type {!Set<number>} */ this.completionGoals_ = new Set();
		/** @private @type {!Array<string>} */ this.requested_ = [];
		/** @private @type {!Map<number, !Mark>} */ this.marks_ = new Map();
		/** @private */ this.graphRadius_ = 0;
		/** @private @type {!Array<!Array<number>>} */ this.edges_ = [];
		/** @private */ this.historyIndex_ = 0;
		/** @private */ this.settle_ = 0;
		/** @private @type {number} */ this.remaining_ = 0;
		/** @private */ this.frame_ = 0;
		/** @private */ this.zoom_ = 1;
		/** @private */ this.panX_ = 0;
		/** @private */ this.panY_ = 0;
		/** @private */ this.dragX_ = 0;
		/** @private */ this.dragY_ = 0;
		/** @private */ this.dragging_ = false;
		/** @private */ this.panning_ = false;
		/** @private */ this.dirty_ = true;
		/** @private */ this.visible_ = false;
		/** @private */ this.full_ = false;
		/** @private */ this.view_ = "remaining";
		/** @private @type {!Array<!SpiralTick>} */ this.spiralTicks_ = [];
		/** @private @type {!Array<!SpiralTick>} */ this.unmatchedTicks_ = [];
		/** @private @type {!Array<!SpiralMark>} */ this.spiralMarks_ = [];
		/** @private @type {?SpiralTick} */ this.spiralHover_ = null;
		/** @private */ this.spiralEnd_ = 0;
		/** @private */ this.spiralLiveAt_ = 0;
		/** @private @type {?number} */ this.position_ = null;
		/** @private @type {number} */ this.origin_ = 0;
		/** @private @type {number} */ this.replayIndex_ = -1;
		/** @private @type {!Array<number>} */ this.transitions_ = [];
		/** @private @type {!Array<!Completion>} */ this.extraCompletions_ = [];

		/** @private @type {!Array<!TimedAction>} */ this.timeline_ = [];
		/** @private @type {!Array<!TimedDependency>} */ this.timelineEdges_ = [];
		/** @private @type {number} */ this.elapsed_ = 0;
		/** @private @type {?ActionNode} */ this.selectedAction_ = null;
		/** @private @type {?number} */ this.remainingSelection_ = null;
		/** @private @type {!Array<number>} */ this.remainingChain_ = [];
		/** @private @type {!Set<number>} */ this.remainingLinks_ = new Set();

		/** @private */ this.showEdges_ = false;
		/** @private @type {?{critical: number, previous: !Int32Array}} */ this.paths_ =
			null;
		/** @private @type {!Set<number>} */ this.path_ = new Set();
		/** @private @type {!Map<number, number>} */ this.pathLinks_ = new Map();
		/** @private @type {!Array<!UntimedRun>} */ this.untimedRuns_ = [];
		/** @private @type {!Set<number>} */ this.sinks_ = new Set();
		/** @private */ this.pathReachesTarget_ = true;

		/** @private */ this.rotationFrames_ = 0;

		/** @private */ this.outcome_ = "";
		/** @private */ this.loaded_ = false;
		/** @private */ this.logLoaded_ = false;
	}

	/** @return {boolean} */
	hasGraph() {
		return this.loaded_;
	}

	/** @return {boolean} */
	hasLog() {
		return this.logLoaded_;
	}

	reset() {
		this.view_ = "remaining";
		this.spiralTicks_ = [];
		this.unmatchedTicks_ = [];
		this.spiralMarks_ = [];
		this.spiralEnd_ = 0;
		this.spiralLiveAt_ = 0;
		this.position_ = null;
		this.origin_ = 0;
		this.replayIndex_ = -1;
		this.transitions_ = [];
		this.extraCompletions_ = [];

		this.selectedAction_ = null;
		this.remainingSelection_ = null;
		this.remainingChain_ = [];
		this.remainingLinks_.clear();
		this.paths_ = null;
		this.path_.clear();
		this.pathPanel_.hidden = true;
		this.timedNodes_.clear();
		this.pathLinks_.clear();
		this.untimedRuns_ = [];
		this.pathReachesTarget_ = true;
		this.rotationFrames_ = 0;
		this.nodes_ = [];
		this.outputs_.clear();
		this.completedTargets_.clear();
		this.outputSets_.clear();
		this.targetOutputs_.clear();
		this.completionGoals_.clear();
		this.expanded_.clear();
		this.requested_ = [];
		this.historyIndex_ = 0;
		this.marks_.clear();
		this.graphRadius_ = 0;
		this.edges_ = [];
		this.dirty_ = true;
		this.full_ = false;
		this.timeline_ = [];
		this.timelineEdges_ = [];
		this.elapsed_ = 0;
		this.outcome_ = "";
		this.loaded_ = false;
		this.logLoaded_ = false;
		this.clearHover();
		this.fit();
		this.detail_.textContent = "";
	}

	/** @param {boolean} visible */
	show(visible) {
		this.visible_ = visible;
		if (visible) this.paint();
		else {
			this.clearHover();
			cancelAnimationFrame(this.frame_);
			this.frame_ = 0;
		}
	}

	/** @param {!Array<string>} targets */
	setTargets(targets) {
		this.requested_ = targets;
		this.dirty_ = true;
	}

	/** @param {!Uint8Array} bytes */
	load(bytes) {
		const { nodes, artifactPath } = ActionQuery.resolve(bytes);
		this.nodes_ = nodes.map((node, index) => {
			for (const id of node.action.getOutputIdsList()) {
				const path = invocationOutputPath(artifactPath(id));
				const matches = this.outputs_.get(path) || [];
				matches.push(index);
				this.outputs_.set(path, matches);
			}
			return {
				label: node.target,
				mnemonic: node.action.getMnemonic(),
				output: node.output,
				color: node.color,
				inputs: Array.from(node.inputs),
				status: "",
				timing: null,
				spawnStart: null,
				spawnEnd: null,
				actionStart: null,
				actionEnd: null,
				observedEnd: null,
			};
		});
		const consumed = new Set(this.nodes_.flatMap((node) => node.inputs));
		this.sinks_.clear();
		this.nodes_.forEach((_node, index) => {
			if (!consumed.has(index)) this.sinks_.add(index);
		});
		this.loaded_ = true;
		this.dirty_ = true;
	}

	/**
	 * @param {!File} file
	 * @param {function():boolean} current
	 * @return {!Promise<void>}
	 */
	async loadLog(file, current) {
		const actions = await ExecutionLog.readActions(file, current);
		if (!current()) return;
		for (const action of actions) {
			const match = this.match_(
				action.outputPaths,
				action.target,
				action.mnemonic,
			);
			// A hit may carry the timestamp from the original execution.
			const start =
				action.outcome === "cache"
					? null
					: timestampMillis(action.spawn?.getMetrics()?.getStartTime() || null);
			const duration = action.duration;
			const end =
				start && start > 0 && duration !== null && duration >= 0
					? start + duration
					: null;
			if (match === undefined) {
				if (end !== null)
					this.extraCompletions_.push({ at: end, mnemonic: action.mnemonic });
				continue;
			}
			const node = this.nodes_[match];
			if (node.status === "Failed" && action.outcome !== "failed") continue;
			node.status =
				action.outcome === "failed"
					? "Failed"
					: action.outcome === "cache" && node.status !== "Executed"
						? "Cache hit"
						: "Executed";
			node.timing = duration ?? node.timing;
			if (start !== null && end !== null) {
				node.spawnStart = Math.min(node.spawnStart ?? start, start);
				node.spawnEnd = Math.max(node.spawnEnd ?? end, end);
			}
		}

		this.logLoaded_ = true;
		this.dirty_ = true;
	}

	/**
	 * @private
	 * @param {!Array<string>} paths
	 * @param {string} label
	 * @param {string} mnemonic
	 * @return {number|undefined}
	 */
	match_(paths, label, mnemonic) {
		/** @type {!Set<number>} */ const candidates = new Set();
		for (const path of paths) {
			if (!path) continue;
			const matches = this.outputs_.get(invocationOutputPath(path)) || [];
			if (matches.length === 1) candidates.add(matches[0]);
			else {
				const narrowed = matches.filter((i) => {
					const node = this.nodes_[i];
					return (
						(!label || node.label === label) &&
						(!mnemonic || node.mnemonic === mnemonic)
					);
				});
				if (narrowed.length === 1) candidates.add(narrowed[0]);
			}
		}
		return candidates.size === 1 ? candidates.values().next().value : undefined;
	}

	/**
	 * @private
	 * @param {!FrontierMark} mark
	 * @param {!InvocationProgress} progress
	 */
	observe_(mark, progress) {
		const event = mark.event;
		if (!event) return;
		const receipt = invocationReceipt(progress, mark.receivedAt);
		const id = event.getId();
		if (id?.getPattern()) {
			for (const child of event.getChildrenList()) {
				const label =
					child.getTargetConfigured()?.getLabel() ||
					child.getTargetCompleted()?.getLabel();
				if (label && !this.expanded_.has(label)) {
					this.expanded_.add(label);
					this.dirty_ = true;
				}
			}
		}
		const setId = id?.getNamedSet()?.getId();
		const files = event.getNamedSetOfFiles();
		if (setId && files) {
			this.outputSets_.set(setId, files);
			if (this.targetOutputs_.size) this.dirty_ = true;
		}
		const completed = id?.getTargetCompleted()?.getLabel();
		const target = event.getCompleted();
		if (completed && target) {
			if (!this.completedTargets_.has(completed))
				this.completedTargets_.set(completed, receipt ?? Infinity);
			this.targetOutputs_.set(completed, target);
			this.dirty_ = true;
		}
		const action = event.getAction();
		if (!action) return;
		const actionId = id?.getActionCompleted();
		const output = action.getPrimaryOutput();
		const path = output
			? [...output.getPathPrefixList(), output.getName()]
					.filter(Boolean)
					.join("/")
			: "";
		const match = this.match_(
			[actionId?.getPrimaryOutput() || "", path],
			actionId?.getLabel() || action.getLabel(),
			action.getType(),
		);
		const start = timestampMillis(action.getStartTime());
		const end = timestampMillis(action.getEndTime());
		if (match === undefined) {
			const at = end || receipt;
			if (at !== null) {
				this.unmatchedTicks_.push({
					at,
					duration: start && end && end >= start ? end - start : null,
					mnemonic: action.getType(),
					color: mnemonicColor(action.getType()),
					label: actionId?.getLabel() || action.getLabel(),
					output: path || actionId?.getPrimaryOutput() || "",
					status: action.getSuccess() ? "Completed" : "Failed",
					estimated: !end,
				});
				this.dirty_ = true;
			}
			return;
		}
		const node = this.nodes_[match];
		if (receipt !== null) node.observedEnd = receipt;
		if (start !== null && start > 0 && end !== null && end >= start) {
			node.actionStart = start;
			node.actionEnd = end;
			this.dirty_ = true;
		}
		this.dirty_ = true;
		if (!node.status || !action.getSuccess()) {
			node.status = action.getSuccess() ? "Completed" : "Failed";
			this.dirty_ = true;
		}
	}

	/** @param {!InvocationProgress} progress */
	observeProgress(progress) {
		if (!this.loaded_) return;
		for (; this.historyIndex_ < progress.history.length; this.historyIndex_++)
			this.observe_(progress.history[this.historyIndex_], progress);
	}

	/** @return {!Array<!Completion>} */
	logCompletions() {
		const completions = this.extraCompletions_.slice();
		for (const node of this.nodes_) {
			if (
				node.actionEnd !== null ||
				node.observedEnd !== null ||
				node.spawnEnd === null
			)
				continue;
			completions.push({ at: node.spawnEnd, mnemonic: node.mnemonic });
		}
		return completions;
	}

	/**
	 * @private
	 * @param {!ActionNode} node
	 * @return {?number}
	 */
	completedAt_(node) {
		return node.actionEnd ?? node.spawnEnd ?? node.observedEnd;
	}

	/**
	 * @param {?number} at
	 * @return {boolean} Whether the remaining graph changed.
	 */
	seek(at) {
		if (at === this.position_) return false;
		this.position_ = at;
		if (this.view_ !== "remaining" && !this.full_) {
			this.clearHover();
			this.paint();
			return false;
		}
		if (this.full_) return false;
		let low = 0;
		let high = this.transitions_.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (this.transitions_[middle] <= (at ?? Infinity)) low = middle + 1;
			else high = middle;
		}
		const index = at === null ? -1 : low;
		if (index === this.replayIndex_) return false;
		this.replayIndex_ = index;
		if (this.loaded_) {
			this.layout_();
			this.paint();
		}
		return true;
	}

	/**
	 * @param {!InvocationProgress} progress
	 * @param {boolean} full
	 * @param {string} view
	 * @param {boolean} connected
	 * @return {string}
	 */
	update(progress, full, view, connected) {
		if (!this.loaded_) return "";
		this.observeProgress(progress);
		const finished = progress.finished?.getFinished();
		const exit = finished?.getExitCode();
		const outcome = finished
			? (exit ? exit.getCode() !== 0 : finished.hasFailureDetail())
				? "Failed"
				: "Succeeded"
			: progress.collectionEnded()
				? "Incomplete"
				: "";
		if (
			outcome !== this.outcome_ ||
			full !== this.full_ ||
			view !== this.view_
		) {
			this.outcome_ = outcome;
			this.full_ = full;
			const changedView = this.view_ !== view;
			this.view_ = view;
			this.replayIndex_ = -1;
			this.canvas_.setAttribute(
				"aria-label",
				this.hasSpiral()
					? "Logarithmic spiral of action completions. Time starts outside and runs inward toward the target."
					: this.view_ === "epoch" && !full
						? "Radial action timing. Click an action to align its downstream path."
						: "Radial action graph. Click an action to highlight its downstream path.",
			);
			this.dirty_ = true;
			if (outcome || changedView) this.fit();
		}
		if (this.hasSpiral()) {
			const clock = invocationWindow(progress);
			this.origin_ = clock?.start ?? 0;
			this.spiralEnd_ = clock?.end ?? 0;
			this.spiralLiveAt_ =
				clock && !outcome && connected ? performance.now() : 0;
		}
		if (this.dirty_) {
			this.transitions_ = [];
			for (const node of this.nodes_) {
				const at = this.completedAt_(node);
				if (at !== null) this.transitions_.push(at);
			}
			for (const at of this.completedTargets_.values())
				this.transitions_.push(at);
			this.transitions_.sort((a, b) => a - b);
			this.layout_();
			if (view === "epoch" && !full) this.buildTimeline_(progress);
			if (this.hasSpiral()) this.buildSpiral_();
		}
		this.paint();

		if (full) return this.nodes_.length.toLocaleString() + " analyzed actions";
		if (this.hasSpiral()) {
			const count = this.spiralTicks_.length;
			return count
				? count.toLocaleString() + " action completions"
				: "Waiting for action completions.";
		}
		if (view === "epoch") {
			const count = this.timeline_.length;
			return count
				? count.toLocaleString() + " timed actions"
				: this.logLoaded_
					? "No actions with usable timing."
					: "Waiting for action timing.";
		}
		return (
			this.remaining_.toLocaleString() +
			" of " +
			this.nodes_.length.toLocaleString() +
			" actions remaining"
		);
	}

	/**
	 * @private
	 * @param {!InvocationProgress} progress
	 */
	buildTimeline_(progress) {
		this.timeline_ = [];
		this.timelineEdges_ = [];
		this.elapsed_ = 0;
		const clock = invocationWindow(progress);
		if (!clock || clock.end <= clock.start) return;
		const origin = clock.start;
		const finish = clock.end;
		this.origin_ = origin;
		const elapsed = finish - origin;
		this.elapsed_ = elapsed;
		this.timedNodes_ = new Map();
		const timedByIndex = this.timedNodes_;
		this.nodes_.forEach((action, index) => {
			const end = this.completedAt_(action);
			const exactStart = action.actionStart ?? action.spawnStart;
			if (end === null || end < origin) return;
			const stop = Math.min(finish, end);
			const start =
				exactStart ??
				(action.timing === null ? null : stop - Math.max(0, action.timing));
			if (start === null || start > stop) return;
			const segment = {
				action,
				start: Math.max(0, start - origin),
				end: stop - origin,
				estimated: exactStart === null,
				angle: 0,
				targetAngle: 0,
				index: 0,
				nodeIndex: index,
			};
			this.timeline_.push(segment);
			timedByIndex.set(index, segment);
		});
		// Rank only zero-duration actions that share a timestamp. For other
		// compatible producer/consumer pairs, ordering by start and end suffices.
		/** @type {!Map<number, number>} */ const ranks = new Map();
		/** @type {!Map<number, !Array<number>>} */ const followers = new Map();
		/** @type {!Map<number, number>} */ const indegree = new Map();
		/** @type {!Array<number>} */ const ready = [];
		for (const segment of this.timeline_) {
			if (segment.start !== segment.end) continue;
			let parents = 0;
			for (const input of segment.action.inputs) {
				const producer = timedByIndex.get(input);
				if (
					!producer ||
					producer.start !== segment.start ||
					producer.end !== segment.end
				)
					continue;
				if (!followers.has(input)) followers.set(input, []);
				followers.get(input).push(segment.nodeIndex);
				parents++;
			}
			indegree.set(segment.nodeIndex, parents);
			if (!parents) ready.push(segment.nodeIndex);
		}
		for (let index = 0; index < ready.length; index++) {
			const node = ready[index];
			for (const child of followers.get(node) || []) {
				ranks.set(
					child,
					Math.max(ranks.get(child) || 0, (ranks.get(node) || 0) + 1),
				);
				const left = indegree.get(child) - 1;
				indegree.set(child, left);
				if (!left) ready.push(child);
			}
		}
		this.timeline_.sort(
			(a, b) =>
				a.start - b.start ||
				a.end - b.end ||
				(ranks.get(a.nodeIndex) || 0) - (ranks.get(b.nodeIndex) || 0),
		);
		this.timeline_.forEach((segment, i) => {
			segment.index = i;
			for (const index of segment.action.inputs) {
				const producer = timedByIndex.get(index);
				if (producer) this.timelineEdges_.push({ producer, consumer: segment });
			}
		});
		this.paths_ = timelinePaths(this.timeline_, this.timelineEdges_);
		this.completionGoals_ = this.requestedOutputs_();
		this.completionNext_ = completionPaths(
			this.nodes_,
			timedByIndex,
			this.completionGoals_,
		);
		this.alignPath_(false);
	}

	/**
	 * @private
	 * @return {!Set<number>}
	 */
	requestedOutputs_() {
		/** @type {!Set<number>} */ const goals = new Set();
		/** @type {!Array<string>} */ const pending = [];
		/** @type {!Set<string>} */ const seen = new Set();
		/** @param {!BuildFile} file */
		const add = (file) => {
			const path = [...file.getPathPrefixList(), file.getName()]
				.filter(Boolean)
				.join("/");
			for (const index of this.outputs_.get(invocationOutputPath(path)) || [])
				goals.add(index);
		};
		this.targetOutputs_.forEach((target, label) => {
			if (this.expanded_.size && !this.expanded_.has(label)) return;
			const groups = target.getOutputGroupList();
			const defaults = groups.filter((group) => group.getName() === "default");
			for (const group of defaults.length ? defaults : groups) {
				for (const file of group.getInlineFilesList()) add(file);
				for (const set of group.getFileSetsList()) pending.push(set.getId());
			}
			for (const file of target.getDirectoryOutputList()) add(file);
		});
		for (let i = 0; i < pending.length; i++) {
			const id = pending[i];
			if (seen.has(id)) continue;
			seen.add(id);
			const group = this.outputSets_.get(id);
			if (!group) continue;
			for (const file of group.getFilesList()) add(file);
			for (const child of group.getFileSetsList()) pending.push(child.getId());
		}
		return goals;
	}

	/** @return {boolean} */
	hasTimeline() {
		return Boolean(
			this.view_ === "epoch" && !this.full_ && this.timeline_.length,
		);
	}

	/** @return {boolean} */
	hasSpiral() {
		return this.view_ === "spiral" && !this.full_;
	}

	/** @private */
	buildSpiral_() {
		this.detail_.textContent = SPIRAL_HELP;
		const ticks = this.unmatchedTicks_.slice();
		for (const node of this.nodes_) {
			const at = this.completedAt_(node);
			if (at === null) continue;
			const duration =
				node.actionStart !== null && node.actionEnd !== null
					? node.actionEnd - node.actionStart
					: node.timing;
			ticks.push({
				at,
				duration,
				mnemonic: node.mnemonic,
				color: node.color,
				label: node.label,
				output: node.output,
				status: node.status,
				estimated: node.actionEnd === null && node.spawnEnd === null,
			});
		}
		const visible = ticks.filter(({ at }) => at >= this.origin_);
		if (this.outcome_ && this.spiralEnd_) {
			for (let i = 0; i < visible.length; i++) {
				const tick = visible[i];
				if (tick.estimated && tick.at > this.spiralEnd_)
					visible[i] = {
						at: this.spiralEnd_,
						duration: tick.duration,
						mnemonic: tick.mnemonic,
						label: tick.label,
						output: tick.output,
						status: tick.status,
						estimated: true,
						color: tick.color,
					};
			}
		}
		this.spiralTicks_ = visible.sort((a, b) => a.at - b.at);
	}

	/**
	 * @private
	 * @param {!CanvasRenderingContext2D} ctx
	 * @param {number} width
	 * @param {number} height
	 * @param {string} foreground
	 * @param {string} border
	 * @param {string} accent
	 */
	drawSpiral_(ctx, width, height, foreground, border, accent) {
		const now =
			this.position_ ??
			this.spiralEnd_ +
				(this.spiralLiveAt_ ? performance.now() - this.spiralLiveAt_ : 0);
		const elapsed = Math.max(0, now - this.origin_);
		const sweep =
			Math.max(1, Math.min(width, height) / 2 - SPIRAL_INSET - 35) * this.zoom_;
		// Arc length is proportional to radius on a logarithmic spiral. Linear
		// radius in age gives equal time intervals equal lengths along the curve.
		const scale = sweep / Math.max(1000, elapsed);
		const outer = SPIRAL_INSET + elapsed * scale;
		const turns = Math.log(outer / SPIRAL_INSET) / SPIRAL_PITCH;
		const samples = Math.max(1, Math.ceil(turns * 20));
		this.spiralMarks_ = [];
		ctx.save();
		ctx.lineCap = "round";
		ctx.strokeStyle = border;
		ctx.lineWidth = 1.25;
		ctx.beginPath();
		ctx.moveTo(0, -SPIRAL_INSET);
		for (let i = 1; i <= samples; i++) {
			const angle = (turns * i) / samples;
			const radius = SPIRAL_INSET * Math.exp(SPIRAL_PITCH * angle);
			ctx.lineTo(Math.sin(angle) * radius, -Math.cos(angle) * radius);
		}
		ctx.stroke();

		this.drawSpiralTimeTicks_(ctx, elapsed, scale, width, height, foreground);

		// Discard ticks outside the largest radius that can intersect the canvas.
		const radiusLimit = Math.hypot(
			width / 2 + Math.abs(this.panX_) + 28,
			height / 2 + Math.abs(this.panY_) + 28,
		);
		const ticks = this.spiralTicks_;
		const first = spiralTickIndex(
			ticks,
			now - Math.max(0, radiusLimit - SPIRAL_INSET) / scale,
		);
		const end = spiralTickIndex(ticks, now, true);
		const step = Math.max(1, Math.ceil((end - first) / 3000));
		// The outward normal makes each mark cross the spiral like a clock tick.
		for (let index = first; index < end; index += step) {
			const tick = ticks[index];
			const radius = SPIRAL_INSET + (now - tick.at) * scale;
			const angle = Math.log(radius / SPIRAL_INSET) / SPIRAL_PITCH;
			const x = Math.sin(angle) * radius;
			const y = -Math.cos(angle) * radius;
			if (
				Math.abs(x + this.panX_) > width / 2 + 28 ||
				Math.abs(y + this.panY_) > height / 2 + 28
			)
				continue;
			const length =
				tick.duration === null
					? 6
					: 6 + Math.min(18, 5 * Math.log1p(tick.duration / 100));
			const dx = Math.sin(angle - SPIRAL_NORMAL_OFFSET) * length;
			const dy = -Math.cos(angle - SPIRAL_NORMAL_OFFSET) * length;
			this.spiralMarks_.push({ tick, x, y, dx, dy });
			ctx.strokeStyle = tick.color;
			ctx.lineWidth = this.spiralHover_ === tick ? 4 : 2;
			ctx.globalAlpha = tick.status === "Cache hit" ? 0.45 : 1;
			ctx.beginPath();
			ctx.moveTo(x, y);
			ctx.lineTo(x + dx, y + dy);
			ctx.stroke();
			if (tick.status === "Failed") {
				ctx.fillStyle = "#cf222e";
				ctx.beginPath();
				ctx.arc(x + dx, y + dy, 2.5, 0, TAU);
				ctx.fill();
			}
		}

		ctx.globalAlpha = 1;
		ctx.strokeStyle = border;
		ctx.lineWidth = 1;
		ctx.beginPath();
		ctx.arc(0, 0, SPIRAL_CLOCK_RADIUS, 0, TAU);
		ctx.stroke();
		const hand = ((elapsed % 1000) / 1000) * TAU;
		ctx.strokeStyle = accent;
		ctx.lineWidth = 2;
		ctx.beginPath();
		ctx.moveTo(Math.sin(hand) * 9, -Math.cos(hand) * 9);
		ctx.lineTo(Math.sin(hand) * 25, -Math.cos(hand) * 25);
		ctx.stroke();
		ctx.fillStyle =
			this.outcome_ && now >= this.spiralEnd_
				? this.outcome_ === "Succeeded"
					? "#1a7f37"
					: this.outcome_ === "Failed"
						? "#cf222e"
						: "#9a6700"
				: accent;
		ctx.beginPath();
		ctx.arc(0, 0, 5, 0, TAU);
		ctx.fill();

		ctx.fillStyle = foreground;
		ctx.font = "11px monospace";
		ctx.textAlign = "left";
		const target = this.marks_.get(-1)?.label || "Build";
		ctx.fillText(
			target + " · " + timeLabel(elapsed),
			12 - width / 2 - this.panX_,
			height / 2 - this.panY_ - 12,
			width - 24,
		);
		ctx.restore();
	}

	/**
	 * @private
	 * @param {!CanvasRenderingContext2D} ctx
	 * @param {number} elapsed
	 * @param {number} scale
	 * @param {number} width
	 * @param {number} height
	 * @param {string} foreground
	 */
	drawSpiralTimeTicks_(ctx, elapsed, scale, width, height, foreground) {
		const pixelsPerMs = scale * Math.hypot(1, 1 / SPIRAL_PITCH);
		const { interval, majorInterval } = timeTickIntervals(elapsed, pixelsPerMs);
		/** @type {!Array<{x: number, y: number, halfWidth: number}>} */
		const labels = [];
		ctx.save();
		ctx.strokeStyle = foreground;
		ctx.fillStyle = foreground;
		ctx.font = "11px monospace";
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.lineWidth = 1;
		for (let time = 0; time <= elapsed; time += interval) {
			const radius = SPIRAL_INSET + (elapsed - time) * scale;
			const angle = Math.log(radius / SPIRAL_INSET) / SPIRAL_PITCH;
			const x = Math.sin(angle) * radius;
			const y = -Math.cos(angle) * radius;
			if (
				Math.abs(x + this.panX_) > width / 2 + 10 ||
				Math.abs(y + this.panY_) > height / 2 + 10
			)
				continue;
			const normalX = Math.sin(angle - SPIRAL_NORMAL_OFFSET);
			const normalY = -Math.cos(angle - SPIRAL_NORMAL_OFFSET);
			const labeled = time % majorInterval === 0;
			const major = labeled || time % 1000 === 0;
			const length = Math.min(major ? 9 : 5, radius - SPIRAL_CLOCK_RADIUS - 2);
			ctx.globalAlpha = major ? 0.63 : 0.29;
			ctx.beginPath();
			ctx.moveTo(x, y);
			ctx.lineTo(x - normalX * length, y - normalY * length);
			ctx.stroke();
			if (!labeled) continue;

			const label = time ? timeLabel(time) : "0 s";
			const halfWidth = ctx.measureText(label).width / 2 + 3;
			const offset = length + 8 + Math.abs(normalX) * halfWidth;
			const labelX = x - normalX * offset;
			const labelY = y - normalY * offset;
			const clockX = Math.max(0, Math.abs(labelX) - halfWidth);
			const clockY = Math.max(0, Math.abs(labelY) - 7);
			if (
				Math.hypot(clockX, clockY) <= SPIRAL_CLOCK_RADIUS ||
				Math.abs(labelX + this.panX_) + halfWidth >= width / 2 ||
				labelY + this.panY_ <= 8 - height / 2 ||
				labelY + this.panY_ >= height / 2 - 24 ||
				labels.some(
					(previous) =>
						Math.abs(previous.y - labelY) < 15 &&
						Math.abs(previous.x - labelX) < previous.halfWidth + halfWidth,
				)
			)
				continue;
			labels.push({ x: labelX, y: labelY, halfWidth });
			ctx.globalAlpha = 0.82;
			ctx.fillText(label, labelX, labelY);
		}
		ctx.restore();
	}

	/**
	 * @private
	 * @param {number} x
	 * @param {number} y
	 * @param {number} pointerX
	 * @param {number} pointerY
	 * @param {!DOMRect} rect
	 */
	hoverSpiral_(x, y, pointerX, pointerY, rect) {
		let distance = 7;
		/** @type {?SpiralTick} */ let nearest = null;
		for (const mark of this.spiralMarks_) {
			const px = x - mark.x;
			const py = y - mark.y;
			const along = Math.min(
				1,
				Math.max(
					0,
					(px * mark.dx + py * mark.dy) / (mark.dx ** 2 + mark.dy ** 2),
				),
			);
			const gap = Math.hypot(px - along * mark.dx, py - along * mark.dy);
			if (gap >= distance) continue;
			distance = gap;
			nearest = mark.tick;
		}
		if (!nearest) {
			this.clearHover();
			return;
		}
		if (nearest !== this.spiralHover_) {
			this.spiralHover_ = nearest;
			this.tooltip_.textContent = [
				nearest.mnemonic,
				nearest.label,
				nearest.output,
				nearest.status,
				(nearest.estimated ? "Estimated completion at " : "Completed at ") +
					timeLabel(nearest.at - this.origin_),
				nearest.duration === null
					? "Duration unavailable"
					: timeLabel(nearest.duration) + " duration",
			]
				.filter(Boolean)
				.join(" · ");
			this.tooltip_.hidden = false;
			this.detail_.textContent = this.tooltip_.textContent;
			this.paint();
		}
		this.placeTooltip_(pointerX, pointerY, rect);
	}

	/** @param {boolean} visible */
	setShowEdges(visible) {
		this.showEdges_ = visible;
		if (!this.hovered_) this.detail_.textContent = this.timelineHelp_();
		this.paint();
	}

	resetPath() {
		this.selectedAction_ = null;
		this.alignPath_(true);
	}

	/** @private @param {boolean} animate */
	alignPath_(animate) {
		const paths = this.paths_;
		if (!paths || paths.critical < 0) return;
		this.clearHover();
		const selected = this.timeline_.findIndex(
			(segment) => segment.action === this.selectedAction_,
		);
		const anchor = selected >= 0 ? selected : paths.critical;
		this.path_.clear();
		this.pathLinks_.clear();
		/** @type {!Array<number>} */ const chain = [];
		if (selected >= 0) {
			for (
				let index = this.timeline_[selected].nodeIndex;
				index >= 0;
				index = this.completionNext_[index]
			)
				chain.push(index);
		} else {
			for (let index = anchor; index >= 0; index = paths.previous[index])
				chain.push(this.timeline_[index].nodeIndex);
			chain.reverse();
		}
		this.untimedRuns_ = [];
		/** @type {?TimedAction} */ let previous = null;
		/** @type {!Array<!UntimedStep>} */ let untimed = [];
		for (let i = 0; i < chain.length; i++) {
			const segment = this.timedNodes_.get(chain[i]);
			if (!segment) {
				untimed.push({ number: i + 1, color: this.nodes_[chain[i]].color });
				continue;
			}
			this.path_.add(segment.index);
			if (previous) {
				if (untimed.length)
					this.untimedRuns_.push({
						before: previous,
						after: segment,
						steps: untimed,
					});
				else this.pathLinks_.set(segment.index, previous.index);
			}
			previous = segment;
			untimed = [];
		}
		if (previous && untimed.length)
			this.untimedRuns_.push({ before: previous, after: null, steps: untimed });
		const last = chain[chain.length - 1];
		const recordedOutput = this.completionGoals_.has(last);
		// Remaining Actions attaches each sink to a requested target or the
		// synthetic build root. Preserve that same edge in the timing view.
		this.pathReachesTarget_ =
			selected < 0 || recordedOutput || this.sinks_.has(last);
		this.renderPath_(chain, recordedOutput);
		const rotate =
			animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		for (const segment of this.timeline_) {
			segment.targetAngle = this.path_.has(segment.index)
				? PATH_ANGLE
				: PATH_ANGLE + (segment.index - anchor) * GOLDEN_ANGLE;
		}
		settleTimeline(
			this.timeline_,
			this.timelineEdges_,
			this.path_,
			this.elapsed_,
		);
		if (!rotate) {
			for (const segment of this.timeline_) segment.angle = segment.targetAngle;
		}
		this.clockTurn_ = rotate
			? signedAngle(PATH_ANGLE - this.timeline_[anchor].angle)
			: 0;
		this.rotationFrames_ = rotate
			? CLOCK_ROTATION_FRAMES + SPOKE_ROTATION_FRAMES
			: 0;
		this.detail_.textContent = this.timelineHelp_();
		this.paint();
	}

	/**
	 * @private
	 * @param {!Array<number>} chain
	 * @param {boolean} recordedOutput
	 */
	renderPath_(chain, recordedOutput) {
		const title = this.selectedAction_
			? this.pathReachesTarget_
				? "Path to completion"
				: "Downstream path"
			: "Critical path";
		const rows = document.createDocumentFragment();
		for (let step = 0; step < chain.length; step++) {
			const index = chain[step];
			const segment = this.timedNodes_.get(index);
			const timing = segment
				? timeLabel(segment.start) +
					" – " +
					timeLabel(segment.end) +
					" · " +
					timeLabel(segment.end - segment.start)
				: "Step " + (step + 1) + " · Timing unavailable";
			const row = this.pathCard_(this.nodes_[index], timing);
			if (segment?.estimated)
				row.title = "Estimated position from event arrival";
			rows.appendChild(row);
		}
		const analyzedEnd = this.selectedAction_ && !recordedOutput;
		const name = !this.pathReachesTarget_
			? "No target connected"
			: analyzedEnd
				? this.marks_.get(-1)?.label || "Build"
				: "Build completion";
		const status = !this.pathReachesTarget_
			? ""
			: analyzedEnd
				? "Analyzed target"
				: this.outcome_
					? this.outcome_ + " · " + timeLabel(this.elapsed_)
					: "In progress";
		rows.appendChild(this.targetCard_(name, status));
		this.showPath_(title, rows);
	}

	/**
	 * @private
	 * @param {!ActionNode} action
	 * @param {string} status
	 * @return {!Element}
	 */
	pathCard_(action, status) {
		const row = document.createElement("li");
		row.className = "bes-action-path-step";
		row.style.setProperty("--bes-path-mnemonic", action.color);
		const mnemonic = document.createElement("strong");
		mnemonic.textContent = action.mnemonic || "Action";
		const detail = document.createElement("code");
		detail.textContent = action.output.split("/").pop() || action.label;
		detail.title = action.output || action.label;
		const text = document.createElement("span");
		text.className = "color-fg-muted text-small";
		text.textContent = status;
		row.append(mnemonic, detail, text);
		return row;
	}

	/**
	 * @private
	 * @param {string} label
	 * @param {string} status
	 * @return {!Element}
	 */
	targetCard_(label, status) {
		const row = document.createElement("li");
		row.className = "bes-action-path-step bes-action-path-finish";
		const name = document.createElement("strong");
		name.textContent = label;
		const text = document.createElement("span");
		text.className = "color-fg-muted text-small";
		text.textContent = status;
		row.append(name, text);
		return row;
	}

	/**
	 * @private
	 * @param {string} title
	 * @param {!DocumentFragment} rows
	 * @param {string=} hint
	 */
	showPath_(title, rows, hint = "") {
		const heading = this.pathPanel_.querySelector("h3");
		const list = this.pathPanel_.querySelector("ol");
		const empty = this.pathPanel_.querySelector("p");
		if (!heading || !list || !empty) return;
		heading.textContent = title;
		list.replaceChildren(rows);
		empty.textContent = hint;
		empty.hidden = !hint;
		this.pathPanel_.hidden = false;
	}

	/** @private */
	renderRemainingPath_() {
		this.remainingLinks_.clear();
		const rows = document.createDocumentFragment();
		const selected = this.remainingSelection_;
		const start =
			selected !== null && this.marks_.has(selected)
				? selected
				: this.remainingChain_.find((id) => this.marks_.has(id));
		if (start === undefined) {
			const hint = this.remaining_
				? "Select an action to see its path to the target."
				: this.outcome_
					? "Replay an earlier time to inspect remaining actions."
					: "No actions remaining.";
			this.showPath_("Downstream actions", rows, hint);
			return;
		}
		this.remainingChain_ = [];
		let id = start;
		while (id >= 0) {
			const mark = this.marks_.get(id);
			const action = mark?.action;
			if (!mark || !action) break;
			this.remainingChain_.push(id);
			this.remainingLinks_.add(id);
			rows.appendChild(
				this.pathCard_(
					action,
					this.full_ ? action.status || "Analyzed action" : "Remaining",
				),
			);
			id = mark.parent;
		}
		const target = this.marks_.get(id);
		if (target)
			rows.appendChild(
				this.targetCard_(
					target.label,
					id === -1 && this.expanded_.size > 1 ? "Build" : "Target",
				),
			);
		this.showPath_("Downstream actions", rows);
	}

	/** @private @return {string} */
	timelineHelp_() {
		const path = this.selectedAction_
			? this.pathReachesTarget_
				? "Path to completion"
				: "Downstream path"
			: "Critical path";
		return (
			path +
			" at 12 o’clock. " +
			(this.selectedAction_
				? "Click empty space to restore the critical path."
				: "Hover for timing or click an action to align its path.") +
			(this.untimedRuns_.length
				? " Open circles show untimed steps in dependency order."
				: "")
		);
	}

	/**
	 * @private
	 * @param {number} width
	 * @param {number} height
	 * @return {number}
	 */
	timelineScale_(width, height) {
		return (
			(Math.max(1, Math.min(width, height) / 2 - 30 - TIMELINE_INSET) *
				this.zoom_) /
			this.elapsed_
		);
	}

	/**
	 * @private
	 * @param {number} x
	 * @param {number} y
	 * @param {number} scale
	 * @return {?TimedAction}
	 */
	inspectTimeline_(x, y, scale) {
		let distance = 7;
		/** @type {?TimedAction} */ let nearest = null;
		const visibleUntil = this.visibleUntil_();
		for (const segment of this.timeline_) {
			if (segment.start > visibleUntil) continue;
			const cos = Math.cos(segment.angle);
			const sin = Math.sin(segment.angle);
			const projection = x * cos + y * sin;
			const outer = timelineRadius(this.elapsed_, segment.start, scale);
			const inner = timelineEndRadius(
				outer,
				this.elapsed_,
				Math.min(segment.end, visibleUntil),
				scale,
			);
			const radius = Math.max(inner, Math.min(outer, projection));
			const gap = Math.hypot(x - radius * cos, y - radius * sin);
			if (gap >= distance) continue;
			distance = gap;
			nearest = segment;
		}
		return nearest;
	}

	/**
	 * @private
	 * @param {?TimedAction} segment
	 * @param {number} x
	 * @param {number} y
	 * @param {!DOMRect} rect
	 */
	showTiming_(segment, x, y, rect) {
		if (!segment) {
			this.clearHover();
			return;
		}
		if (this.hovered_ !== segment) {
			this.hovered_ = segment;
			this.tooltip_.textContent = [
				segment.action.mnemonic,
				segment.action.label,
				segment.action.output,
				segment.action.status,
				segment.estimated ? "Estimated position from event arrival" : "",
				timeLabel(segment.start) + " to " + timeLabel(segment.end),
				timeLabel(segment.end - segment.start) + " duration",
			]
				.filter(Boolean)
				.join(" · ");
			this.detail_.textContent = this.tooltip_.textContent;
			this.tooltip_.hidden = false;
			this.paint();
		}
		this.placeTooltip_(x, y, rect);
	}

	/**
	 * @private
	 * @param {number} x
	 * @param {number} y
	 * @param {!DOMRect} rect
	 */
	placeTooltip_(x, y, rect) {
		const width = this.tooltip_.offsetWidth;
		const height = this.tooltip_.offsetHeight;
		this.tooltip_.style.left =
			Math.max(5, Math.min(x + 12, rect.width - width - 5)) + "px";
		this.tooltip_.style.top =
			Math.max(5, y + height + 12 < rect.height ? y + 12 : y - height - 12) +
			"px";
	}

	clearHover() {
		if (!this.hovered_ && !this.spiralHover_) return;
		this.hovered_ = null;
		this.spiralHover_ = null;
		this.tooltip_.hidden = true;
		this.detail_.textContent = this.hasSpiral()
			? SPIRAL_HELP
			: this.timelineHelp_();
		this.paint();
	}

	/**
	 * @private
	 * @param {!CanvasRenderingContext2D} ctx
	 * @param {number} width
	 * @param {number} height
	 * @param {string} foreground
	 * @param {string} border
	 * @param {string} accent
	 */
	drawTimeline_(ctx, width, height, foreground, border, accent) {
		const scale = this.timelineScale_(width, height);
		ctx.save();
		ctx.font = "11px monospace";
		ctx.textAlign = "left";
		ctx.strokeStyle = border;
		ctx.fillStyle = foreground;
		ctx.lineWidth = 1;
		for (let i = 0; i < 4; i++) {
			const time = (this.elapsed_ * i) / 4;
			const radius = timelineRadius(this.elapsed_, time, scale);
			ctx.setLineDash(i ? [2, 5] : []);
			ctx.beginPath();
			ctx.arc(0, 0, radius, 0, TAU);
			ctx.stroke();
			ctx.fillText(i ? timeLabel(time) : "0 s", 6, -radius + 13);
		}
		if (
			this.showEdges_ &&
			this.outcome_ &&
			this.pathReachesTarget_ &&
			!this.untimedRuns_.some((run) => !run.after) &&
			this.position_ === null &&
			!this.rotationFrames_
		) {
			let lastEnd = -1;
			for (const index of this.path_)
				lastEnd = Math.max(lastEnd, this.timeline_[index].end);
			if (lastEnd >= 0) {
				ctx.strokeStyle = foreground;
				ctx.globalAlpha = 0.6;
				ctx.setLineDash([2, 5]);
				ctx.beginPath();
				ctx.moveTo(0, -timelineRadius(this.elapsed_, lastEnd, scale));
				ctx.lineTo(0, -14);
				ctx.stroke();
			}
		}
		ctx.setLineDash([]);
		ctx.strokeStyle = foreground;
		ctx.fillStyle = foreground;
		if (this.showEdges_) {
			if (!this.selectedAction_) this.drawTimelineEdges_(ctx, scale, false);
			if (this.selectedAction_ || this.hovered_ || this.path_.size > 1)
				this.drawTimelineEdges_(ctx, scale, true);
		}
		ctx.lineCap = "round";
		const visibleUntil = this.visibleUntil_();
		for (const segment of this.timeline_) {
			if (segment.start > visibleUntil) continue;
			const a = timelineRadius(this.elapsed_, segment.start, scale);
			const b = timelineEndRadius(
				a,
				this.elapsed_,
				Math.min(segment.end, visibleUntil),
				scale,
			);
			const cos = Math.cos(segment.angle);
			const sin = Math.sin(segment.angle);
			ctx.strokeStyle = segment.action.color || foreground;
			ctx.lineWidth =
				this.hovered_ === segment || this.path_.has(segment.index) ? 4 : 2;
			ctx.globalAlpha = segment.action.status === "Cache hit" ? 0.45 : 0.85;
			ctx.beginPath();
			ctx.moveTo(a * cos, a * sin);
			ctx.lineTo(b * cos, b * sin);
			ctx.stroke();
			if (segment.action.status === "Failed" && segment.end <= visibleUntil) {
				ctx.fillStyle = "#cf222e";
				ctx.beginPath();
				ctx.arc(b * cos, b * sin, 3, 0, TAU);
				ctx.fill();
			}
		}
		if (this.position_ === null && this.outcome_ && !this.rotationFrames_)
			this.drawUntimedPath_(ctx, scale, foreground);
		const playhead = Math.max(0, Math.min(this.elapsed_, visibleUntil));
		ctx.globalAlpha = 1;
		ctx.strokeStyle = accent;
		ctx.setLineDash([2, 4]);
		ctx.lineWidth = 1.5;
		ctx.beginPath();
		ctx.arc(0, 0, timelineRadius(this.elapsed_, playhead, scale), 0, TAU);
		ctx.stroke();
		ctx.restore();
	}

	/**
	 * @private
	 * @param {!CanvasRenderingContext2D} ctx
	 * @param {number} scale
	 * @param {string} foreground
	 */
	drawUntimedPath_(ctx, scale, foreground) {
		if (!this.untimedRuns_.length) return;
		ctx.save();
		ctx.strokeStyle = foreground;
		ctx.lineWidth = 1.5;
		ctx.font = "bold 9px monospace";
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		const size = 8;
		const spacing = 19;
		const outer = timelineRadius(this.elapsed_, 0, scale);
		for (const { before, after, steps } of this.untimedRuns_) {
			const start = timelineRadius(this.elapsed_, before.start, scale);
			const from = timelineEndRadius(start, this.elapsed_, before.end, scale);
			const to = after
				? timelineRadius(this.elapsed_, after.start, scale)
				: this.pathReachesTarget_
					? 14
					: Math.max(14, from - (steps.length + 1) * spacing);
			const room = from - to;
			// These markers carry order only. A side lane gives them space
			// when timed endpoints are too close to show them on the spoke.
			const side = room < (steps.length + 1) * spacing;
			const stack = (steps.length - 1) * spacing;
			const top = Math.max(
				14 + stack,
				Math.min(outer - size, (from + to + stack) / 2),
			);
			const x = side ? 23 : 0;
			/** @type {!Array<number>} */
			const places = steps.map((_step, index) =>
				side
					? top - index * spacing
					: from - ((index + 1) * room) / (steps.length + 1),
			);
			if (this.showEdges_) {
				ctx.setLineDash([4, 3]);
				ctx.globalAlpha = 0.8;
				ctx.beginPath();
				ctx.moveTo(0, -from);
				for (const radius of places) {
					ctx.lineTo(x, -radius - size);
					ctx.moveTo(x, -radius + size);
				}
				if (after || this.pathReachesTarget_) {
					const last = places[places.length - 1];
					if (side && to >= last) ctx.quadraticCurveTo(x + 13, -to + 8, 0, -to);
					else ctx.lineTo(0, -to);
				}
				ctx.stroke();
				ctx.setLineDash([]);
				ctx.globalAlpha = 1;
			}
			const background = getComputedStyle(this.canvas_).backgroundColor;
			places.forEach((radius, index) => {
				const y = -radius;
				const step = steps[index];
				ctx.beginPath();
				ctx.arc(x, y, size, 0, TAU);
				ctx.fillStyle = background;
				ctx.fill();
				ctx.strokeStyle = step.color || foreground;
				ctx.lineWidth = 2;
				ctx.stroke();
				ctx.fillStyle = foreground;
				ctx.fillText(String(step.number), x, y);
			});
			ctx.strokeStyle = foreground;
			ctx.lineWidth = 1.5;
		}
		ctx.restore();
	}

	/**
	 * @private
	 * @param {!CanvasRenderingContext2D} ctx
	 * @param {number} scale
	 * @param {boolean} emphasized
	 */
	drawTimelineEdges_(ctx, scale, emphasized) {
		ctx.lineCap = "butt";
		ctx.lineWidth = emphasized ? 1.5 : 1.15;
		ctx.globalAlpha = emphasized ? 0.9 : 0.43;
		const heads = new Path2D();
		ctx.beginPath();
		for (const edge of this.timelineEdges_) {
			const { producer, consumer } = edge;
			const highlighted = this.selectedAction_
				? this.path_.has(producer.index) || this.path_.has(consumer.index)
				: this.pathLinks_.get(consumer.index) === producer.index ||
					producer === this.hovered_ ||
					consumer === this.hovered_;
			if (highlighted === emphasized)
				this.traceVisibleEdge_(ctx, heads, edge, scale);
		}
		ctx.stroke();
		ctx.fill(heads);
	}

	/**
	 * @private
	 * @param {!CanvasRenderingContext2D} ctx
	 * @param {!Path2D} heads
	 * @param {!TimedDependency} edge
	 * @param {number} scale
	 */
	traceVisibleEdge_(ctx, heads, edge, scale) {
		const { producer, consumer } = edge;
		const limit = this.visibleUntil_();
		if (producer.end > limit || consumer.start > limit) return;
		const start = timelineRadius(this.elapsed_, producer.start, scale);
		const from = timelineEndRadius(start, this.elapsed_, producer.end, scale);
		const to = timelineRadius(this.elapsed_, consumer.start, scale);
		traceTimelineEdge(ctx, heads, producer, consumer, from, to);
	}

	/** @private @return {number} */
	visibleUntil_() {
		return this.position_ === null ? Infinity : this.position_ - this.origin_;
	}

	/** @param {!WheelEvent} event */
	wheel(event) {
		if (!this.loaded_) return;
		event.preventDefault();
		this.clearHover();
		this.zoom_ = Math.max(
			0.3,
			Math.min(24, this.zoom_ * Math.exp(-event.deltaY * 0.002)),
		);
		this.paint();
	}

	/** @param {!PointerEvent} event */
	start(event) {
		if (event.button !== 0) return;
		this.clearHover();
		this.dragging_ = true;
		this.panning_ = false;
		this.dragX_ = event.clientX;
		this.dragY_ = event.clientY;
		this.canvas_.setPointerCapture(event.pointerId);
	}

	/** @param {!PointerEvent} event */
	move(event) {
		if (this.dragging_) {
			if (
				!this.panning_ &&
				Math.hypot(event.clientX - this.dragX_, event.clientY - this.dragY_) < 4
			)
				return;
			this.panning_ = true;
			this.panX_ += event.clientX - this.dragX_;
			this.panY_ += event.clientY - this.dragY_;
			this.dragX_ = event.clientX;
			this.dragY_ = event.clientY;
			this.paint();
			return;
		}
		const rect = this.canvas_.getBoundingClientRect();
		const offsetX = event.clientX - rect.left - rect.width / 2 - this.panX_;
		const offsetY = event.clientY - rect.top - rect.height / 2 - this.panY_;
		if (this.hasSpiral()) {
			this.hoverSpiral_(
				offsetX,
				offsetY,
				event.clientX - rect.left,
				event.clientY - rect.top,
				rect,
			);
			return;
		}
		if (this.hasTimeline()) {
			const segment = this.inspectTimeline_(
				offsetX,
				offsetY,
				this.timelineScale_(rect.width, rect.height),
			);
			this.showTiming_(
				segment,
				event.clientX - rect.left,
				event.clientY - rect.top,
				rect,
			);
			return;
		}
		const hit = this.inspectRemaining_(event);
		const nearest = hit === null ? undefined : this.marks_.get(hit);
		const action = nearest?.action;
		this.detail_.textContent = action
			? [
					action.mnemonic,
					action.label,
					action.output,
					action.status || "No execution record",
					action.timing === null
						? ""
						: (action.timing / 1000).toFixed(3) + " s",
				]
					.filter(Boolean)
					.join(" · ")
			: nearest?.label || "";
	}

	/**
	 * @private
	 * @param {!PointerEvent} event
	 * @return {?number}
	 */
	inspectRemaining_(event) {
		const rect = this.canvas_.getBoundingClientRect();
		const scale = this.scale_(rect.width, rect.height);
		const x = event.clientX - rect.left - rect.width / 2 - this.panX_;
		const y = event.clientY - rect.top - rect.height / 2 - this.panY_;
		/** @type {?number} */ let nearest = null;
		let distance = 11;
		this.marks_.forEach((mark, id) => {
			const gap = Math.hypot(mark.x * scale - x, mark.y * scale - y);
			if (gap >= distance) return;
			distance = gap;
			nearest = id;
		});
		return nearest;
	}

	/** @param {!KeyboardEvent} event */
	selectFromKeyboard(event) {
		const step =
			event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
		if ((!step && event.key !== "Escape") || this.hasSpiral()) return;
		if (this.hasTimeline()) {
			const current = this.timeline_.findIndex(
				(segment) => segment.action === this.selectedAction_,
			);
			const candidate =
				step && this.timeline_.length
					? this.timeline_[
							current < 0
								? step > 0
									? 0
									: this.timeline_.length - 1
								: (current + step + this.timeline_.length) %
									this.timeline_.length
						].action
					: null;
			this.selectedAction_ = candidate;
			this.alignPath_(true);
		} else {
			/** @type {!Array<number>} */ const ids = [];
			for (const id of this.marks_.keys()) if (id >= 0) ids.push(id);
			const current =
				this.remainingSelection_ === null
					? -1
					: ids.indexOf(this.remainingSelection_);
			this.remainingSelection_ =
				step && ids.length
					? ids[
							current < 0
								? step > 0
									? 0
									: ids.length - 1
								: (current + step + ids.length) % ids.length
						]
					: null;
			this.renderRemainingPath_();
			this.paint();
		}
		event.preventDefault();
	}

	/** @param {!PointerEvent=} event */
	end(event) {
		const select = this.dragging_ && !this.panning_;
		this.dragging_ = false;
		if (!select || !event) return;
		if (!this.hasTimeline()) {
			if (this.view_ !== "remaining" && !this.full_) return;
			const hit = this.inspectRemaining_(event);
			if (hit === null || hit < 0) return;
			this.remainingSelection_ = hit;
			this.renderRemainingPath_();
			this.paint();
			return;
		}
		const rect = this.canvas_.getBoundingClientRect();
		const segment = this.inspectTimeline_(
			event.clientX - rect.left - rect.width / 2 - this.panX_,
			event.clientY - rect.top - rect.height / 2 - this.panY_,
			this.timelineScale_(rect.width, rect.height),
		);
		const action = segment?.action ?? null;
		if (action === this.selectedAction_) return;
		this.selectedAction_ = action;
		this.alignPath_(true);
	}

	fit() {
		this.clearHover();
		this.zoom_ = 1;
		this.panX_ = this.panY_ = 0;
		this.paint();
	}

	/**
	 * @private
	 * @param {string} label
	 * @return {boolean}
	 */
	targetComplete_(label) {
		const at = this.completedTargets_.get(label);
		return (
			at !== undefined && (this.position_ === null || at <= this.position_)
		);
	}

	/** @private */
	layout_() {
		this.clearHover();
		this.dirty_ = false;
		this.remaining_ = 0;
		this.detail_.textContent = "";
		this.pathPanel_.hidden = true;
		this.remainingLinks_.clear();
		const previous = this.marks_;
		const previousRadius = this.graphRadius_;
		this.settle_ = 0;
		this.marks_ = new Map();
		this.graphRadius_ = 0;
		this.edges_ = [];
		/** @type {!Array<string>} */
		const labels = this.expanded_.size
			? Array.from(this.expanded_)
			: this.requested_;
		this.marks_.set(-1, {
			label: labels.length === 1 ? labels[0] : "Build",
			action: null,
			parent: -1,
			depth: 0,
			x: 0,
			y: 0,
			vx: 0,
			vy: 0,
			preferredRadius: 0,
			degree: 0,
		});
		if (this.view_ !== "remaining" && !this.full_) return;
		if (this.outcome_ && this.position_ === null && !this.full_) {
			this.renderRemainingPath_();
			return;
		}

		/** @type {!Map<string, number>} */
		const targetRoots = new Map();
		labels.forEach((label, index) => {
			targetRoots.set(label, labels.length === 1 ? -1 : -2 - index);
		});
		/** @type {!Array<number>} */ const pending = [];
		/** @type {!Array<!Array<!Mark>>} */ const ranks = [];
		/** @type {!Map<number, !Array<number>>} */ const targetActions = new Map();
		// Top-level sinks are actions whose outputs aren't consumed by another
		// action in this graph. Attach each to its requested target when known.
		for (const id of this.sinks_) {
			const root = targetRoots.get(this.nodes_[id].label) ?? -1;
			const children = targetActions.get(root) || [];
			children.push(id);
			targetActions.set(root, children);
		}
		/**
		 * @param {number} parent
		 * @param {number} id
		 * @param {string} label
		 * @param {?ActionNode} action
		 */
		const add = (parent, id, label, action) => {
			if (this.marks_.has(id)) return;
			if (id >= 0) this.remaining_++;
			const depth = (this.marks_.get(parent)?.depth || 0) + 1;
			/** @type {!Mark} */
			const mark = {
				label,
				action,
				parent,
				depth,
				x: 0,
				y: 0,
				vx: 0,
				vy: 0,
				preferredRadius: 0,
				degree: 0,
			};
			this.marks_.set(id, mark);
			const rank = ranks[depth - 1] || (ranks[depth - 1] = []);
			rank.push(mark);
			pending.push(id);
		};
		targetRoots.forEach((id, label) => {
			if (id !== -1 && (this.full_ || !this.targetComplete_(label))) {
				add(-1, id, label, null);
				this.edges_.push([-1, id]);
			}
		});
		pending.unshift(-1);
		for (let i = 0; i < pending.length; i++) {
			const id = pending[i];
			const mark = this.marks_.get(id);
			if (
				!mark ||
				(!this.full_ &&
					this.targetComplete_(mark.label) &&
					id < 0 &&
					labels.length === 1)
			)
				continue;
			/** @type {!Array<number>} */
			const children = mark.action?.inputs || targetActions.get(id) || [];
			for (const child of children) {
				const action = this.nodes_[child];
				const at = this.completedAt_(action);
				if (
					!this.full_ &&
					(this.position_ === null
						? Boolean(action.status)
						: at !== null && at <= this.position_)
				)
					continue;
				add(id, child, action.label, action);
				this.edges_.push([id, child]);
			}
		}
		// Allocate area with node count so a wide rank occupies a band of
		// usable space instead of requiring an enormous circumference.
		let inner = 18;
		for (const rank of ranks) {
			const outer = Math.max(
				inner + RANK_GAP,
				Math.sqrt(inner ** 2 + rank.length * 125),
			);
			rank.forEach((mark, index) => {
				const fraction =
					rank.length > 6
						? 0.12 + 0.76 * (((index * GOLDEN_ANGLE) / TAU) % 1)
						: 0.5;
				mark.preferredRadius = Math.sqrt(
					inner ** 2 + fraction * (outer ** 2 - inner ** 2),
				);
				const angle = (index * TAU) / rank.length - Math.PI / 2;
				mark.x = Math.cos(angle) * mark.preferredRadius;
				mark.y = Math.sin(angle) * mark.preferredRadius;
			});
			inner = outer;
		}
		this.graphRadius_ = ranks.length ? inner + NODE_SPACING : 0;
		for (const [parent, child] of this.edges_) {
			const a = /** @type {!Mark} */ (this.marks_.get(parent));
			const b = /** @type {!Mark} */ (this.marks_.get(child));
			a.degree++;
			b.degree++;
		}
		if (previousRadius && this.graphRadius_) {
			const ratio = this.graphRadius_ / previousRadius;
			this.marks_.forEach((mark, id) => {
				const old = previous.get(id);
				if (!old) return;
				mark.x = old.x * ratio;
				mark.y = old.y * ratio;
			});
		}
		this.renderRemainingPath_();
		this.settle_ = 42;
	}

	/** @private */
	step_() {
		for (const [parent, dep] of this.edges_) {
			const a = /** @type {!Mark} */ (this.marks_.get(parent));
			const b = /** @type {!Mark} */ (this.marks_.get(dep));
			const dx = b.x - a.x;
			const dy = b.y - a.y;
			const distance = Math.hypot(dx, dy);
			if (!distance) continue;
			const force = ((distance - RANK_GAP) / distance) * 0.045;
			const weight = force / Math.sqrt(Math.max(a.degree, b.degree));
			a.vx += dx * weight;
			a.vy += dy * weight;
			b.vx -= dx * weight;
			b.vy -= dy * weight;
		}

		// Check nearby dots in both dimensions, including different ranks.
		/** @type {!Map<string, !Array<!Mark>>} */ const cells = new Map();
		for (const mark of this.marks_.values()) {
			const cx = Math.floor(mark.x / NODE_SPACING);
			const cy = Math.floor(mark.y / NODE_SPACING);
			for (let y = cy - 1; y <= cy + 1; y++) {
				for (let x = cx - 1; x <= cx + 1; x++) {
					const nearby = cells.get(x + "," + y);
					if (!nearby) continue;
					for (const other of nearby) {
						const dx = mark.x - other.x || (mark.y === other.y ? 1 : 0);
						const dy = mark.y - other.y;
						const distance = Math.hypot(dx, dy);
						if (distance >= NODE_SPACING) continue;
						const push = ((NODE_SPACING - distance) / distance) * 0.23;
						mark.vx += dx * push;
						mark.vy += dy * push;
						other.vx -= dx * push;
						other.vy -= dy * push;
					}
				}
			}
			const key = cx + "," + cy;
			const cell = cells.get(key);
			if (cell) cell.push(mark);
			else cells.set(key, [mark]);
		}

		for (const mark of this.marks_.values()) {
			if (!mark.depth) {
				mark.vx = mark.vy = 0;
				continue;
			}
			const radius = Math.hypot(mark.x, mark.y);
			if (radius) {
				const pull = ((mark.preferredRadius - radius) / radius) * 0.075;
				mark.vx += mark.x * pull;
				mark.vy += mark.y * pull;
			}
			const speed = Math.hypot(mark.vx, mark.vy);
			const step = speed > 12 ? 12 / speed : 1;
			mark.x += mark.vx * step;
			mark.y += mark.vy * step;
			const limit = this.graphRadius_ / Math.hypot(mark.x, mark.y);
			if (limit < 1) {
				mark.x *= limit;
				mark.y *= limit;
			}
			mark.vx *= 0.64;
			mark.vy *= 0.64;
		}
	}

	/**
	 * @private
	 * @param {number} width
	 * @param {number} height
	 * @return {number}
	 */
	scale_(width, height) {
		return (
			this.zoom_ *
			Math.min(1, Math.min(width, height) / (this.graphRadius_ * 2 + 75))
		);
	}

	paint() {
		if (!this.visible_ || !this.loaded_ || this.frame_) return;
		this.frame_ = requestAnimationFrame(() => {
			this.frame_ = 0;
			if (this.settle_ > 0) {
				this.step_();
				this.settle_--;
			}
			if (this.hasTimeline() && this.rotationFrames_ > 0) {
				this.rotationFrames_--;
				for (const segment of this.timeline_) {
					if (this.rotationFrames_ >= SPOKE_ROTATION_FRAMES)
						segment.angle += this.clockTurn_ / CLOCK_ROTATION_FRAMES;
					else if (this.rotationFrames_)
						segment.angle +=
							signedAngle(segment.targetAngle - segment.angle) * 0.22;
					else segment.angle = segment.targetAngle;
				}
			}
			this.draw_();
			if (
				this.settle_ > 0 ||
				(this.hasTimeline() && this.rotationFrames_ > 0) ||
				(this.hasSpiral() && this.spiralLiveAt_ && this.position_ === null)
			)
				this.paint();
		});
	}

	/** @private */
	draw_() {
		const { width, height } = this.canvas_.getBoundingClientRect();
		const ctx = /** @type {?CanvasRenderingContext2D} */ (
			this.canvas_.getContext("2d")
		);
		if (!ctx || !width || !height) return;
		const dpr = window.devicePixelRatio || 1;
		if (this.canvas_.width !== Math.round(width * dpr))
			this.canvas_.width = Math.round(width * dpr);
		if (this.canvas_.height !== Math.round(height * dpr))
			this.canvas_.height = Math.round(height * dpr);
		const styles = getComputedStyle(this.canvas_);
		const fg = styles.color;
		const border =
			styles.getPropertyValue("--borderColor-default").trim() || "#8c959f";
		const scale = this.scale_(width, height);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, width, height);
		ctx.translate(width / 2 + this.panX_, height / 2 + this.panY_);
		const accent =
			styles.getPropertyValue("--fgColor-accent").trim() || "#0969da";
		if (this.hasSpiral()) {
			this.drawSpiral_(ctx, width, height, fg, border, accent);
			return;
		}
		if (this.hasTimeline()) {
			this.drawTimeline_(ctx, width, height, fg, border, accent);
		}
		/**
		 * @param {!Mark} mark
		 * @return {!Array<number>}
		 */
		const position = (mark) => [mark.x * scale, mark.y * scale];
		ctx.lineWidth = 1;
		ctx.strokeStyle = border;
		ctx.globalAlpha = Math.min(0.72, 11 / Math.sqrt(this.edges_.length));
		ctx.beginPath();
		for (const [parent, child] of this.edges_) {
			const a = position(/** @type {!Mark} */ (this.marks_.get(parent)));
			const b = position(/** @type {!Mark} */ (this.marks_.get(child)));
			ctx.moveTo(a[0], a[1]);
			ctx.lineTo(b[0], b[1]);
		}
		ctx.stroke();
		ctx.globalAlpha = 1;
		if (this.remainingLinks_.size) {
			ctx.strokeStyle = fg;
			ctx.lineWidth = 2;
			ctx.beginPath();
			for (const id of this.remainingLinks_) {
				const mark = this.marks_.get(id);
				const parent = mark && this.marks_.get(mark.parent);
				if (!mark || !parent) continue;
				const from = position(mark);
				const to = position(parent);
				ctx.moveTo(from[0], from[1]);
				ctx.lineTo(to[0], to[1]);
			}
			ctx.stroke();
		}
		this.marks_.forEach((mark, id) => {
			const [x, y] = position(mark);
			if (
				Math.abs(x + this.panX_) > width / 2 + 20 ||
				Math.abs(y + this.panY_) > height / 2 + 20
			)
				return;
			const action = mark.action;
			ctx.fillStyle = action?.color || "#0969da";
			if (id === -1 && this.outcome_ && this.position_ === null)
				ctx.fillStyle =
					this.outcome_ === "Succeeded"
						? "#1a7f37"
						: this.outcome_ === "Failed"
							? "#cf222e"
							: "#9a6700";
			if (action?.status === "Failed") ctx.fillStyle = "#cf222e";
			ctx.globalAlpha = action?.status === "Cache hit" ? 0.45 : 1;
			ctx.beginPath();
			ctx.arc(
				x,
				y,
				id === -1 ? 11 : Math.max(2, Math.min(7, (action ? 6 : 8) * scale)),
				0,
				TAU,
			);
			ctx.fill();
			ctx.globalAlpha = 1;
		});
		this.drawRemainingLabels_(ctx, width, height, scale, fg);
	}
	/**
	 * @private
	 * @param {!CanvasRenderingContext2D} ctx
	 * @param {number} width
	 * @param {number} height
	 * @param {number} scale
	 * @param {string} foreground
	 */
	drawRemainingLabels_(ctx, width, height, scale, foreground) {
		const maxWidth = Math.max(1, Math.min(225, width - 16));
		/** @type {!Array<{x: number, y: number, halfWidth: number}>} */
		const labels = [];
		/**
		 * @param {number} id
		 * @param {!Mark} mark
		 */
		const draw = (id, mark) => {
			const x = mark.x * scale;
			const y = mark.y * scale + (id === -1 ? 26 : 17);
			if (
				Math.abs(x + this.panX_) > width / 2 ||
				Math.abs(y + this.panY_) > height / 2
			)
				return;
			const text = mark.action?.mnemonic || mark.label;
			ctx.font = id === -1 ? "bold 13px monospace" : "11px monospace";
			const halfWidth = Math.min(maxWidth, ctx.measureText(text).width) / 2 + 4;
			if (
				labels.some(
					(label) =>
						Math.abs(y - label.y) < 15 &&
						Math.abs(x - label.x) < label.halfWidth + halfWidth,
				)
			)
				return;
			labels.push({ x, y, halfWidth });
			ctx.fillText(text, x, y, maxWidth);
		};
		ctx.fillStyle = foreground;
		ctx.textAlign = "center";
		const root = this.marks_.get(-1);
		if (root) draw(-1, root);
		for (const id of this.remainingLinks_) {
			const mark = this.marks_.get(id);
			if (mark) draw(id, mark);
		}
		this.marks_.forEach((mark, id) => {
			if (labels.length >= 90 || id === -1 || this.remainingLinks_.has(id))
				return;
			if (id >= 0 ? scale >= 0.9 : scale >= 0.7 || this.marks_.size <= 40)
				draw(id, mark);
		});
	}
}

exports = InvocationActionMap;
