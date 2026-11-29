/** @fileoverview Labels and kinds from Bazel query protobufs. */
goog.module("bcrfrontend.queryTargets");

const Target = goog.requireType("proto.blaze_query.Target");

const PALETTE = ["#3284cf", "#2a906c", "#9272cb", "#bc7439", "#bd657c"];

/** @typedef {{label: string, kind: string, location: string, labels: !Array<string>, edges: !Array<number>, x: number, y: number, color: string}} */
let QueryNode;
/**
 * @param {!Target} target
 * @return {?QueryNode}
 */
function readTarget(target) {
	const node = {
		label: "",
		kind: "",
		location: "",
		labels: [],
		edges: [],
		x: 0,
		y: 0,
		color: "",
	};
	const rule = target.getRule();
	const source = target.getSourceFile();
	const output = target.getGeneratedFile();
	const group = target.getPackageGroup();
	const environments = target.getEnvironmentGroup();
	if (rule) {
		node.label = rule.getName();
		node.kind = rule.getRuleClass();
		node.location = rule.getLocation();
		node.labels = rule.getRuleInputList();
	} else if (source) {
		node.label = source.getName();
		node.kind = "Source file";
		node.location = source.getLocation();
	} else if (output) {
		node.label = output.getName();
		node.kind = "Generated file";
		node.location = output.getLocation();
		node.labels = [output.getGeneratingRule()];
	} else if (group) {
		node.label = group.getName();
		node.kind = "Package group";
		node.labels = group.getIncludedPackageGroupList();
	} else if (environments) {
		node.label = environments.getName();
		node.kind = "Environment group";
		node.labels = environments.getEnvironmentList();
	}
	if (!node.label) return null;
	let hash = 0;
	for (let i = 0; i < node.kind.length; i++)
		hash = (31 * hash + node.kind.charCodeAt(i)) >>> 0;
	node.color = PALETTE[hash % PALETTE.length];
	return node;
}

exports = { QueryNode, readTarget };
