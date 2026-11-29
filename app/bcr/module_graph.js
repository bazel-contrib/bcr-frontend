/** @fileoverview A force-directed view of Bazel's resolved module graph. */
goog.module("bcrfrontend.moduleGraph");

const { createDom } = goog.require("goog.dom");
const { forcePositions } = goog.require("bcrfrontend.forceGraph");

/** @typedef {!Object<string, *>} */
let Record;
/** @typedef {{label: string, root: boolean, inputs: !Set<number>, consumers: !Array<number>}} */
let ModuleNode;

/**
 * Bazel emits a tree with shared modules represented by abbreviated copies.
 * Merge each occurrence by its module key and keep each distinct dependency.
 * @param {*} json
 * @return {{nodes: !Array<!ModuleNode>, edges: number}}
 */
function readModuleGraph(json) {
	if (!json || typeof json !== "object" || Array.isArray(json))
		throw new Error("Expected a Bazel module graph.");
	const root = /** @type {!Record} */ (json);
	/** @type {!Array<!ModuleNode>} */
	const nodes = [];
	/** @type {!Map<string, number>} */
	const indices = new Map();
	/** @type {!Array<{entry: !Record, parent: number}>} */
	const stack = [{ entry: root, parent: -1 }];
	let edges = 0;
	while (stack.length) {
		const item = stack.pop();
		const entry = item.entry;
		const key = String(entry["key"] || "");
		if (!key) continue;
		let index = indices.get(key);
		if (index === undefined) {
			index = nodes.length;
			indices.set(key, index);
			const name = String(entry["name"] || "");
			const version = String(entry["version"] || "");
			nodes.push({
				label: name ? name + (version ? "@" + version : "") : key,
				root: item.parent < 0,
				inputs: new Set(),
				consumers: [],
			});
		}
		if (item.parent >= 0 && !nodes[item.parent].inputs.has(index)) {
			nodes[item.parent].inputs.add(index);
			nodes[index].consumers.push(item.parent);
			edges++;
		}
		const dependencyFields = /** @type {!Array<string>} */ ([
			"dependencies",
			"indirectDependencies",
			"cycles",
		]);
		for (const property of dependencyFields) {
			const values = entry[property];
			if (!Array.isArray(values)) continue;
			for (let i = values.length - 1; i >= 0; i--) {
				const child = /** @type {*} */ (values[i]);
				if (child && typeof child === "object")
					stack.push({ entry: /** @type {!Record} */ (child), parent: index });
			}
		}
	}
	if (!nodes.length) throw new Error("The module graph is empty.");
	return { nodes, edges };
}

/**
 * @param {string} tag
 * @param {!Object<string, string>} attrs
 * @return {!SVGElement}
 */
function svgNode(tag, attrs) {
	const node = /** @type {!SVGElement} */ (
		document.createElementNS("http://www.w3.org/2000/svg", tag)
	);
	for (const [name, value] of Object.entries(attrs))
		node.setAttribute(name, value);
	return node;
}

/**
 * @param {*} json
 * @return {!Element}
 */
function moduleGraph(json) {
	const { nodes, edges } = readModuleGraph(json);
	const host = createDom("div", "bf-module-graph", "Laying out module graph…");
	void renderModuleGraph(host, nodes, edges);
	return host;
}

/**
 * @param {!Element} host
 * @param {!Array<!ModuleNode>} nodes
 * @param {number} edges
 */
async function renderModuleGraph(host, nodes, edges) {
	const positions = await forcePositions(
		nodes.map((node) => node.inputs),
		nodes.map((node) => node.consumers),
		edges,
		140,
		100,
		() => host.isConnected,
	);
	if (!positions || !host.isConnected) return;
	const x = positions.x.map((value) => value * 140);
	const y = positions.y.map((value) => value * 100);
	let left = Infinity,
		top = Infinity,
		right = -Infinity,
		bottom = -Infinity;
	for (let i = 0; i < nodes.length; i++) {
		left = Math.min(left, x[i]);
		right = Math.max(right, x[i] + 12 + nodes[i].label.length * 8);
		top = Math.min(top, y[i]);
		bottom = Math.max(bottom, y[i]);
	}
	const fitted = {
		x: left - 48,
		y: top - 40,
		width: right - left + 64,
		height: bottom - top + 80,
	};
	const surface = svgNode("svg", {
		"class": "bf-module-surface",
		"role": "img",
		"aria-label": "Force-directed module dependency graph",
	});
	const arrow = svgNode("marker", {
		"id": "bf-module-arrow",
		"viewBox": "0 0 8 8",
		"refX": "8",
		"refY": "4",
		"markerWidth": "7",
		"markerHeight": "7",
		"orient": "auto",
	});
	arrow.append(
		svgNode("path", { "d": "M0 0L8 4L0 8Z", "class": "bf-module-arrow" }),
	);
	const defs = svgNode("defs", {});
	defs.append(arrow);
	surface.append(defs);
	const links = svgNode("g", { "class": "bf-module-edges" });
	const vertices = svgNode("g", {});
	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i];
		for (const j of node.inputs) {
			if (i === j) {
				links.append(
					svgNode("path", {
						"d": `M${x[i] + 6},${y[i] - 3} c24,-20 24,26 0,6`,
						"marker-end": "url(#bf-module-arrow)",
					}),
				);
				continue;
			}
			const dx = x[j] - x[i];
			const dy = y[j] - y[i];
			const scale = Math.min(0.35, 9 / (Math.hypot(dx, dy) || 1));
			links.append(
				svgNode("line", {
					"x1": String(x[i] + dx * scale),
					"y1": String(y[i] + dy * scale),
					"x2": String(x[j] - dx * scale),
					"y2": String(y[j] - dy * scale),
					"marker-end": "url(#bf-module-arrow)",
				}),
			);
		}
		const vertex = svgNode("g", {
			"class": node.root ? "bf-module-node bf-module-root" : "bf-module-node",
		});
		const title = svgNode("title", {});
		title.textContent = node.label;
		const label = svgNode("text", {
			"x": String(x[i] + 12),
			"y": String(y[i] + 4),
		});
		label.textContent = node.label;
		vertex.append(
			title,
			svgNode("circle", {
				"cx": String(x[i]),
				"cy": String(y[i]),
				"r": node.root ? "8" : "5",
			}),
			label,
		);
		vertices.append(vertex);
	}
	surface.append(links, vertices);

	/** @type {{x: number, y: number, width: number, height: number}} */
	const view = {
		x: fitted.x,
		y: fitted.y,
		width: fitted.width,
		height: fitted.height,
	};
	const paint = () =>
		surface.setAttribute(
			"viewBox",
			[view.x, view.y, view.width, view.height].join(" "),
		);
	const zoom = (/** number */ factor) => {
		if (view.width * factor < 70 || view.width * factor > fitted.width * 6)
			return;
		view.x -= (view.width * (factor - 1)) / 2;
		view.y -= (view.height * (factor - 1)) / 2;
		view.width *= factor;
		view.height *= factor;
		paint();
	};
	paint();
	const controls = createDom(
		"div",
		"bes-backend-actions mb-2",
		createDom(
			"span",
			"text-small color-fg-muted",
			nodes.length + " modules · " + edges + " dependencies",
		),
	);
	const control = (
		/** string */ label,
		/** string */ text,
		/** function():void */ action,
	) => {
		const button = createDom(
			"button",
			{ "type": "button", "class": "btn btn-sm", "aria-label": label },
			text,
		);
		button.addEventListener("click", action);
		controls.append(button);
	};
	control("Zoom in", "+", () => zoom(0.8));
	control("Zoom out", "−", () => zoom(1.25));
	control("Fit graph", "Fit", () => {
		Object.assign(view, fitted);
		paint();
	});
	surface.addEventListener(
		"wheel",
		(/** !Event */ event) => {
			const wheel = /** @type {!WheelEvent} */ (event);
			if (!wheel.ctrlKey && !wheel.metaKey) return;
			wheel.preventDefault();
			zoom(wheel.deltaY < 0 ? 0.88 : 1.14);
		},
		{ passive: false },
	);
	/** @type {number} */
	let lastX = 0;
	/** @type {number} */
	let lastY = 0;
	surface.addEventListener("pointerdown", (/** !Event */ event) => {
		const pointer = /** @type {!PointerEvent} */ (event);
		if (pointer.button !== 0) return;
		lastX = pointer.clientX;
		lastY = pointer.clientY;
		surface.setPointerCapture(pointer.pointerId);
	});
	surface.addEventListener("pointermove", (/** !Event */ event) => {
		const pointer = /** @type {!PointerEvent} */ (event);
		if (!surface.hasPointerCapture(pointer.pointerId)) return;
		const size = surface.getBoundingClientRect();
		const scale = Math.max(view.width / size.width, view.height / size.height);
		view.x -= (pointer.clientX - lastX) * scale;
		view.y -= (pointer.clientY - lastY) * scale;
		lastX = pointer.clientX;
		lastY = pointer.clientY;
		paint();
	});
	host.replaceChildren(controls, surface);
}

exports = { moduleGraph };
