/** @fileoverview A ranked view of Bazel's resolved module graph. */
goog.module("bcrfrontend.moduleGraph");

const { createDom } = goog.require("goog.dom");
const {
	NODE_WIDTH,
	NODE_HEIGHT,
	placeRanks,
	topologicalRanks,
	rankConnectedComponents,
} = goog.require("bcrfrontend.rankedGraph");

/** @typedef {!Object<string, *>} */
let Record;
/** @typedef {{label: string, href: string, root: boolean, inputs: !Set<number>, consumers: !Array<number>}} */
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
				href:
					name && version
						? "/modules/" +
							encodeURIComponent(name) +
							"/" +
							encodeURIComponent(version)
						: "",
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
	const host = createDom("div", "bf-module-graph");
	renderModuleGraph(host, nodes, edges);
	return host;
}

/**
 * @param {!Element} host
 * @param {!Array<!ModuleNode>} nodes
 * @param {number} edges
 */
function renderModuleGraph(host, nodes, edges) {
	const dependencies = nodes.map((node) => Array.from(node.inputs));
	/** @type {!Array<!Array<number>>} */
	const dependents = nodes.map((node) => node.consumers);
	const ranks =
		topologicalRanks(
			dependents.map((/** !Array<number> */ links) => links.length),
			dependencies,
		) || rankConnectedComponents(dependencies, dependents);
	const { positions, width, height } = placeRanks(ranks);
	/** @type {!Array<number>} */
	const x = positions.map((position) => position.x);
	/** @type {!Array<number>} */
	const y = positions.map((position) => position.y);
	const fitted = { x: 0, y: 0, width: width + 48, height };
	const surface = svgNode("svg", {
		"class": "bf-module-surface",
		"role": "group",
		"aria-label": "Ranked module dependency graph",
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
			const dx = x[j] - x[i];
			const dy = y[j] - y[i];
			const fromX = x[i] + (dx < 0 ? -NODE_WIDTH / 2 : NODE_WIDTH / 2);
			const toX = x[j] + (dx > 0 ? -NODE_WIDTH / 2 : NODE_WIDTH / 2);
			const fromY = y[i] - (i === j ? 10 : 0);
			const toY = y[j] + (i === j ? 10 : 0);
			const bend =
				dx === 0
					? fromX + Math.min(40, 22 + Math.abs(dy) / 8)
					: (fromX + toX) / 2;
			links.append(
				svgNode("path", {
					"d": `M${fromX},${fromY} C${bend},${fromY} ${bend},${toY} ${toX},${toY}`,
					"marker-end": "url(#bf-module-arrow)",
				}),
			);
		}
		const vertex = svgNode(node.href ? "a" : "g", {
			"class": node.root ? "bf-module-node bf-module-root" : "bf-module-node",
		});
		if (node.href) {
			vertex.setAttribute("href", node.href);
			vertex.setAttribute("aria-label", node.label);
		}
		const title = svgNode("title", {});
		title.textContent = node.label;
		const label = svgNode("text", {
			"x": String(x[i]),
			"y": String(y[i]),
			"text-anchor": "middle",
			"dominant-baseline": "central",
		});
		label.textContent =
			node.label.length > 24 ? node.label.slice(0, 23) + "…" : node.label;
		vertex.append(
			title,
			svgNode("rect", {
				"x": String(x[i] - NODE_WIDTH / 2),
				"y": String(y[i] - NODE_HEIGHT / 2),
				"width": String(NODE_WIDTH),
				"height": String(NODE_HEIGHT),
				"rx": "6",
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
	/** @type {number} */
	let activePointer = -1;
	let dragged = false;
	surface.addEventListener("pointerdown", (/** !Event */ event) => {
		const pointer = /** @type {!PointerEvent} */ (event);
		if (pointer.button !== 0 || !pointer.isPrimary) return;
		activePointer = pointer.pointerId;
		lastX = pointer.clientX;
		lastY = pointer.clientY;
		dragged = false;
	});
	surface.addEventListener("pointermove", (/** !Event */ event) => {
		const pointer = /** @type {!PointerEvent} */ (event);
		if (pointer.pointerId !== activePointer || (pointer.buttons & 1) === 0)
			return;
		const dx = pointer.clientX - lastX;
		const dy = pointer.clientY - lastY;
		if (!dragged) {
			if (Math.hypot(dx, dy) < 4) return;
			dragged = true;
			surface.setPointerCapture(pointer.pointerId);
		}
		const size = surface.getBoundingClientRect();
		const scale = Math.max(view.width / size.width, view.height / size.height);
		view.x -= dx * scale;
		view.y -= dy * scale;
		lastX = pointer.clientX;
		lastY = pointer.clientY;
		paint();
	});
	const endDrag = () => {
		activePointer = -1;
	};
	surface.addEventListener("pointerup", endDrag);
	surface.addEventListener("pointercancel", endDrag);
	surface.addEventListener("dragstart", (/** !Event */ event) =>
		event.preventDefault(),
	);
	surface.addEventListener(
		"click",
		(/** !Event */ event) => {
			if (!dragged || !(/** @type {!MouseEvent} */ (event).detail)) return;
			event.preventDefault();
			event.stopPropagation();
			dragged = false;
		},
		true,
	);
	host.replaceChildren(controls, surface);
}

exports = { moduleGraph };
