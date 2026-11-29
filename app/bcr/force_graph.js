/** @fileoverview Force-directed positions for dependency graphs. */
goog.module("bcrfrontend.forceGraph");

/**
 * Place dependencies using spring attraction and local repulsion.
 * @param {!Array<!Set<number>>} inputs
 * @param {!Array<!Array<number>>} consumers
 * @param {number} edgeCount
 * @param {number} stepX
 * @param {number} stepY
 * @param {function():boolean} current
 * @return {!Promise<?{x: !Float64Array, y: !Float64Array, columns: number, rows: number}>}
 */
async function forcePositions(
	inputs,
	consumers,
	edgeCount,
	stepX,
	stepY,
	current,
) {
	const count = inputs.length;
	const columns = Math.max(2, Math.ceil(Math.sqrt((count * stepY) / stepX)));
	const rows = Math.ceil(count / columns);
	const stride = Math.ceil(columns / 2) + 4;
	const x = new Float64Array(count);
	const y = new Float64Array(count);
	const vx = new Float64Array(count);
	const vy = new Float64Array(count);
	const fx = new Float64Array(count);
	const fy = new Float64Array(count);
	const degree = inputs.map((node, index) =>
		Math.max(1, node.size + consumers[index].length),
	);

	// Seed with connected actions close to one another, with reproducible offsets.
	const seen = new Uint8Array(count);
	/** @type {!Array<number>} */
	const order = [];
	const enqueue = (/** number */ neighbor) => {
		if (seen[neighbor]) return;
		seen[neighbor] = 1;
		order.push(neighbor);
	};
	for (let i = 0; i < count; i++) {
		if (seen[i]) continue;
		seen[i] = 1;
		let position = order.length;
		order.push(i);
		for (; position < order.length; position++) {
			const index = order[position];
			inputs[index].forEach(enqueue);
			consumers[index].forEach(enqueue);
		}
	}
	order.forEach((index, slot) => {
		x[index] = (slot % columns) + 0.18 * Math.sin(index * 2.4);
		y[index] = Math.floor(slot / columns) + 0.18 * Math.cos(index * 2.4);
	});

	const passes = Math.max(
		8,
		Math.min(72, Math.floor(650000 / (count + edgeCount))),
	);
	let sliceStart = performance.now();
	for (let pass = 0; pass < passes; pass++) {
		/** @type {!Map<number, {x: number, y: number, count: number}>} */
		const cells = new Map();
		for (let i = 0; i < count; i++) {
			const key =
				Math.floor((x[i] + 2) / 2) + stride * Math.floor((y[i] + 2) / 2);
			const cell = cells.get(key) || { x: 0, y: 0, count: 0 };
			cell.x += x[i];
			cell.y += y[i];
			cell.count++;
			cells.set(key, cell);
			fx[i] = ((columns - 1) / 2 - x[i]) * 0.006;
			fy[i] = ((rows - 1) / 2 - y[i]) * 0.006;
		}
		for (let i = 0; i < count; i++) {
			const key =
				Math.floor((x[i] + 2) / 2) + stride * Math.floor((y[i] + 2) / 2);
			for (let row = -1; row <= 1; row++) {
				for (let col = -1; col <= 1; col++) {
					const cell = cells.get(key + row * stride + col);
					if (!cell) continue;
					const self = row === 0 && col === 0 ? 1 : 0;
					const neighbors = cell.count - self;
					if (!neighbors) continue;
					const dx = (x[i] * cell.count - cell.x) / neighbors;
					const dy = (y[i] * cell.count - cell.y) / neighbors;
					const distance = Math.max(0.12, Math.hypot(dx, dy));
					const repulsion =
						(0.16 * Math.min(neighbors, 6) * Math.max(0, 1.65 - distance)) /
						distance;
					fx[i] += dx * repulsion;
					fy[i] += dy * repulsion;
				}
			}
			for (const j of consumers[i]) {
				const dx = x[j] - x[i];
				const dy = y[j] - y[i];
				const distance = Math.max(0.12, Math.hypot(dx, dy));
				const spring =
					(0.28 * (distance - 1.3)) /
					(distance * Math.sqrt(Math.max(degree[i], degree[j])));
				fx[i] += dx * spring;
				fy[i] += dy * spring;
				fx[j] -= dx * spring;
				fy[j] -= dy * spring;
			}
		}
		const cooling = 0.1 + 0.4 * (1 - pass / passes);
		for (let i = 0; i < count; i++) {
			vx[i] = Math.max(-cooling, Math.min(cooling, (vx[i] + fx[i]) * 0.58));
			vy[i] = Math.max(-cooling, Math.min(cooling, (vy[i] + fy[i]) * 0.58));
			x[i] = Math.max(-1, Math.min(columns, x[i] + vx[i]));
			y[i] = Math.max(-1, Math.min(rows, y[i] + vy[i]));
		}
		if (performance.now() - sliceStart >= 10) {
			await new Promise((/** function(number):void */ resolve) =>
				requestAnimationFrame(resolve),
			);
			if (!current()) return null;
			sliceStart = performance.now();
		}
	}
	return { x, y, columns, rows };
}

exports = { forcePositions };
