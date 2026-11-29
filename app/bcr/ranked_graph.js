/** @fileoverview Shared topological ranking and graph placement. */
goog.module("bcrfrontend.rankedGraph");

const NODE_WIDTH = 186;
const NODE_HEIGHT = 50;
const DOT_RADIUS = 6;
const COLUMN_GAP = 62;
const ROW_GAP = 20;
const PADDING = 24;

/** @typedef {{rank: number, x: number, y: number, compact: boolean}} */
let Position;

/**
 * @param {!Array<number>} remaining
 * @param {!Array<!Array<number>>} consumers
 * @return {?Array<number>}
 */
function topologicalRanks(remaining, consumers) {
	/** @type {!Array<number>} */
	const ranks = Array.from({ length: remaining.length }, () => 0);
	/** @type {!Array<number>} */
	const ready = [];
	for (let i = 0; i < remaining.length; i++) {
		if (remaining[i] === 0) ready.push(i);
	}
	for (let i = 0; i < ready.length; i++) {
		const producer = ready[i];
		for (const index of consumers[producer]) {
			ranks[index] = Math.max(ranks[index], ranks[producer] + 1);
			if (--remaining[index] === 0) ready.push(index);
		}
	}
	return ready.length === remaining.length ? ranks : null;
}

/**
 * @param {!Array<number>} ranks
 * @param {!Array<boolean>=} compact
 * @return {{positions: !Array<!Position>, width: number, height: number}}
 */
function placeRanks(ranks, compact = []) {
	/** @type {!Array<!Position>} */
	const positions = [];
	/** @type {!Array<!Array<!Position>>} */
	const layers = [];
	let maxLayerSize = 0;
	for (let i = 0; i < ranks.length; i++) {
		const node = { rank: ranks[i], compact: Boolean(compact[i]), x: 0, y: 0 };
		positions.push(node);
		const layer = layers[node.rank] ?? (layers[node.rank] = []);
		layer.push(node);
		maxLayerSize = Math.max(maxLayerSize, layer.length);
	}
	// Wrap wide layers into several columns, preserving the order of layers.
	const rowLimit = Math.max(
		8,
		Math.ceil(
			Math.sqrt(
				(maxLayerSize * (NODE_WIDTH + COLUMN_GAP)) / (NODE_HEIGHT + ROW_GAP),
			),
		),
	);
	/** @type {number} */
	let columnLeft = PADDING;
	let height = 0;
	for (const layer of layers) {
		for (let start = 0; start < layer.length; start += rowLimit) {
			const column = layer.slice(start, start + rowLimit);
			const columnWidth = column.every((node) => node.compact)
				? DOT_RADIUS * 2
				: NODE_WIDTH;
			let rowTop = PADDING;
			for (const node of column) {
				const rowHeight = node.compact ? DOT_RADIUS * 2 : NODE_HEIGHT;
				node.x = columnLeft + columnWidth / 2;
				node.y = rowTop + rowHeight / 2;
				rowTop += rowHeight + ROW_GAP;
			}
			columnLeft += columnWidth + COLUMN_GAP;
			height = Math.max(height, rowTop - ROW_GAP + PADDING);
		}
	}
	const width = positions.length ? columnLeft - COLUMN_GAP + PADDING : 0;
	return { positions, width, height };
}

/**
 * Condense dependency cycles into a DAG and give each cycle a common rank.
 * @param {!Array<!Array<number>>} linksOut
 * @param {!Array<!Array<number>>} linksIn
 * @return {!Array<number>}
 */
function rankConnectedComponents(linksOut, linksIn) {
	const visited = new Uint8Array(linksOut.length);
	/** @type {!Array<number>} */
	const finished = [];
	for (let start = 0; start < linksOut.length; start++) {
		/** @type {!Array<number>} */
		const pending = [start];
		while (pending.length) {
			const node = /** @type {number} */ (pending.pop());
			if (node < 0) {
				finished.push(~node);
			} else if (!visited[node]) {
				visited[node] = 1;
				pending.push(~node);
				for (const consumer of linksOut[node]) pending.push(consumer);
			}
		}
	}
	const component = new Int32Array(linksOut.length).fill(-1);
	let count = 0;
	for (let i = finished.length - 1; i >= 0; i--) {
		const start = finished[i];
		if (component[start] >= 0) continue;
		/** @type {!Array<number>} */
		const pending = [start];
		component[start] = count;
		while (pending.length) {
			const node = /** @type {number} */ (pending.pop());
			for (const input of linksIn[node]) {
				if (component[input] >= 0) continue;
				component[input] = count;
				pending.push(input);
			}
		}
		count++;
	}
	/** @type {!Array<!Set<number>>} */
	const links = Array.from({ length: count }, () => new Set());
	/** @type {!Array<number>} */
	const indegrees = Array.from({ length: count }, () => 0);
	linksOut.forEach((outgoing, index) => {
		const from = component[index];
		for (const consumer of outgoing) {
			const to = component[consumer];
			if (from === to || links[from].has(to)) continue;
			links[from].add(to);
			indegrees[to]++;
		}
	});
	const ranks = /** @type {!Array<number>} */ (
		topologicalRanks(
			indegrees,
			links.map((link) => Array.from(link)),
		)
	);
	return linksOut.map((_, index) => ranks[component[index]]);
}

exports = {
	NODE_WIDTH,
	NODE_HEIGHT,
	DOT_RADIUS,
	COLUMN_GAP,
	PADDING,
	topologicalRanks,
	rankConnectedComponents,
	placeRanks,
};
