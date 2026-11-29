/** @fileoverview Route the experimental Bazel tools. */
goog.module("bcrfrontend.tools");

const ActionQuery = goog.require("bcrfrontend.ActionQuery");
const { BazelFrontendComponent } = goog.require("bcrfrontend.bazelFrontend");
const CommandProfile = goog.require("bcrfrontend.CommandProfile");
const Query = goog.require("bcrfrontend.Query");
const ExecutionLog = goog.require("bcrfrontend.ExecutionLog");
const dom = goog.require("goog.dom");
const BrowserEvent = goog.requireType("goog.events.BrowserEvent");
const soy = goog.require("goog.soy");
const { Component, Route } = goog.require("stack.ui");
const { ContentSelect } = goog.require("bcrfrontend.ContentSelect");
const { InvocationGroupsComponent } = goog.require(
	"bcrfrontend.invocationGroups",
);
const { RemoteCacheComponent } = goog.require("bcrfrontend.remoteCache");
const { RemoteExecutionComponent } = goog.require(
	"bcrfrontend.remoteExecution",
);
const { remoteWorker, toolsCatalog, toolsSelect } = goog.require(
	"soy.bcrfrontend.tools",
);

class ToolsSelect extends ContentSelect {
	/** @param {?dom.DomHelper=} opt_domHelper */
	constructor(opt_domHelper) {
		super(opt_domHelper);
	}

	/** @override */
	createDom() {
		this.setElementInternal(soy.renderAsElement(toolsSelect));
	}

	/**
	 * @override
	 * @param {!Route} route
	 */
	goHere(route) {
		this.select("catalog", route.add("catalog"));
	}

	/** @override @param {!Route} route */
	goDown(route) {
		if (route.peek() === "invocation") this.select("invocations", route);
		else super.goDown(route);
	}

	/**
	 * @override
	 * @param {string} name
	 * @param {!Route} route
	 */
	selectFail(name, route) {
		if (name === "catalog") {
			this.addTab(name, new ToolsCatalogComponent(this.dom_));
			this.select(name, route);
			return;
		}
		if (name === "invocations") {
			this.addTab(name, new InvocationGroupsComponent(this.dom_));
			this.select(name, route);
			return;
		}
		if (name === "remote-cache") {
			this.addTab(name, new RemoteCacheComponent(this.dom_));
			this.select(name, route);
			return;
		}
		if (name === "remote-execution") {
			this.addTab(name, new RemoteExecutionComponent(this.dom_));
			this.select(name, route);
			return;
		}
		if (name === "remote-worker") {
			this.addTab(name, new RemoteWorkerComponent(this.dom_));
			this.select(name, route);
			return;
		}
		if (name === "bazel-frontend") {
			this.addTab(name, new BazelFrontendComponent(this.dom_));
			this.select(name, route);
			return;
		}
		if (name === "query") {
			this.addTab(name, new Query(this.dom_));
			this.select(name, route);
			return;
		}
		if (name === "action-query") {
			this.addTab(name, new ActionQuery(this.dom_));
			this.select(name, route);
			return;
		}
		if (name === "command-profile") {
			this.addTab(name, new CommandProfile(this.dom_));
			this.select(name, route);
			return;
		}
		if (name === "execution-log") {
			this.addTab(name, new ExecutionLog(this.dom_));
			this.select(name, route);
			return;
		}
		super.selectFail(name, route);
	}
}

class RemoteWorkerComponent extends Component {
	/** @param {?dom.DomHelper=} helper */
	constructor(helper) {
		super(helper);
		this.loaded_ = false;
		this.mountLifetime_ = new AbortController();
	}

	/** @override */
	disposeInternal() {
		this.mountLifetime_.abort();
		super.disposeInternal();
	}

	/** @override */
	createDom() {
		this.setElementInternal(soy.renderAsElement(remoteWorker));
	}

	/** @override @param {!Route} route */
	goHere(route) {
		super.goHere(route);
		if (this.loaded_) return;
		this.loaded_ = true;
		const mountPoint = /** @type {!HTMLElement} */ (
			this.getElementStrict().querySelector("[data-remote-worker]")
		);
		const style = document.createElement("link");
		style.rel = "stylesheet";
		style.href = "/browser-worker/style.css";
		document.head.appendChild(style);
		const script = document.createElement("script");
		script.type = "module";
		script.src = "/browser-worker/dist/page.js";
		script.onload = () => {
			script.remove();
			if (this.mountLifetime_.signal.aborted) return;
			const mount =
				/** @type {?function(!HTMLElement, !AbortSignal):!Promise<void>} */ (
					window["bcrMountRemoteWorker"]
				);
			if (mount) {
				mount(mountPoint, this.mountLifetime_.signal).catch(() => {
					if (this.mountLifetime_.signal.aborted) return;
					mountPoint.textContent =
						"Could not start the Browser Tab Worker panel.";
				});
			} else {
				mountPoint.textContent =
					"Browser Tab Worker assets did not initialize.";
			}
		};
		script.onerror = () => {
			script.remove();
			mountPoint.textContent = "Browser Tab Worker assets could not load.";
		};
		document.head.appendChild(script);
	}
}

class ToolsCatalogComponent extends Component {
	/** @param {?dom.DomHelper=} opt_domHelper */
	constructor(opt_domHelper) {
		super(opt_domHelper);
	}

	/** @override */
	createDom() {
		this.setElementInternal(soy.renderAsElement(toolsCatalog));
	}

	/** @override */
	enterDocument() {
		super.enterDocument();
		const root = this.getElementStrict();
		const tiles = /** @type {!HTMLElement} */ (
			root.querySelector(".tools-net-links")
		);
		const title = /** @type {!HTMLElement} */ (
			root.querySelector("[data-tool-preview-title]")
		);
		const summary = /** @type {!HTMLElement} */ (
			root.querySelector("[data-tool-preview-text]")
		);
		this.getHandler().listen(
			tiles,
			["pointerover", "focusin"],
			(/** !BrowserEvent */ event) => {
				const target = event.target;
				if (!(target instanceof Element)) return;
				const tile = target.closest("[data-tool-preview]");
				if (!tile) return;
				const label = tile.getAttribute("data-tool-label");
				if (title.textContent === label) return;
				title.textContent = label;
				summary.textContent = tile.getAttribute("data-tool-preview");
			},
		);
	}
}

exports.ToolsSelect = ToolsSelect;
