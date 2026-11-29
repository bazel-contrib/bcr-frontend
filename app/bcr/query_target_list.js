/** @fileoverview A labeled list of targets returned by Bazel query. */
goog.module("bcrfrontend.queryTargetList");

const QueryResult = goog.require("proto.blaze_query.QueryResult");
const { createDom } = goog.require("goog.dom");
const soy = goog.require("goog.soy");
const { ruleKindStyle } = goog.require("bcrfrontend.packages");
const { readTarget } = goog.require("bcrfrontend.queryTargets");
const { ruleKindChip } = goog.require("soy.bcrfrontend.packages");

const PAGE_SIZE = 200;

/**
 * @param {!Uint8Array} bytes
 * @return {!Element}
 */
function queryTargetList(bytes) {
	const targets = QueryResult.deserializeBinary(bytes).getTargetList();
	if (!targets.length)
		return createDom("p", "color-fg-muted mb-0", "No targets matched.");
	const list = createDom("ul", "bf-query-targets");
	const button = createDom(
		"button",
		{ "class": "btn btn-sm mt-2", "type": "button" },
		"Show more",
	);
	/** @type {number} */
	let next = 0;
	const appendPage = () => {
		const end = Math.min(next + PAGE_SIZE, targets.length);
		while (next < end) {
			const target = readTarget(targets[next++]);
			if (!target) continue;
			const style = ruleKindStyle(target.kind);
			list.append(
				createDom(
					"li",
					{},
					soy.renderAsElement(ruleKindChip, {
						rule: target.kind,
						bg: style.bg,
						fg: style.fg,
					}),
					createDom("code", {}, target.label),
				),
			);
		}
		button.hidden = next >= targets.length;
	};
	button.addEventListener("click", appendPage);
	appendPage();
	return createDom(
		"div",
		{},
		createDom(
			"div",
			"text-small color-fg-muted mb-1",
			targets.length.toLocaleString() + " targets",
		),
		list,
		button,
	);
}

exports = { queryTargetList };
