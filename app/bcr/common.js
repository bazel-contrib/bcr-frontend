/**
 * @fileoverview Common top-level shared interfaces and utils.
 */
goog.module("bcrfrontend.common");

const InputHandler = goog.require("goog.ui.ac.InputHandler");
const Keyboard = goog.require("stack.ui.Keyboard");
const Registry = goog.require("proto.build.stack.bazel.registry.v1.Registry");
const Select = goog.require("stack.ui.Select");
const dom = goog.require("goog.dom");
const nextTick = goog.require("goog.async.nextTick");
const { Component } = goog.require("stack.ui");
const { MVS } = goog.require("bcrfrontend.mvs");

/**
 * Interface that defines the minimum API methods we need on the root object.
 *
 * @interface
 */
class Application {
	/**
	 * Returns a set of named flags.  This is a way to pass in compile-time global
	 * constants into goog.modules.
	 * @returns {!Map<string,string>}
	 */
	getOptions() {}

	/**
	 * Returns the cached mvs data.
	 * @returns {!MVS}
	 */
	getMvs() {}

	/**
	 * @param {!Array<string>} path
	 */
	setLocation(path) {}

	/**
	 * @returns {!Keyboard}
	 */
	getKbd() {}

	/**
	 * @param {string} _msg
	 */
	notifyError(_msg) {}

	/**
	 * Shows a transient success message.
	 * @param {string} _message
	 * @param {number=} _opt_dismiss
	 */
	toastSuccess(_message, _opt_dismiss) {}

	/**
	 * Returns the registry proto loaded at startup, before symbols are decorated.
	 * Synchronous: components rendering during the initial route can read
	 * registry-wide metadata (e.g. the BCR submodule URL/commit) without
	 * awaiting the symbols-load promise.
	 * @returns {!Registry}
	 */
	getRegistry() {}

	/**
	 * Returns a promise that resolves when symbols are loaded and decorated.
	 * Calling this starts the symbols.pb.gz fetch if it hasn't started yet, so
	 * only call it where symbols are genuinely needed.
	 * @returns {!Promise<*>}
	 */
	getRegistryWithSymbols() {}

	/**
	 * Like getRegistryWithSymbols, but returns null instead of starting the
	 * fetch when symbols haven't been requested yet. For cosmetic consumers
	 * (the side-pane symbol count) that shouldn't pull in ~56MB of protobuf.
	 * @returns {?Promise<*>}
	 */
	getRegistryWithSymbolsIfLoaded() {}

	/**
	 * Returns a promise that resolves when packages (BUILD-file extraction) are
	 * loaded and decorated.
	 * @returns {!Promise<*>}
	 */
	getRegistryWithPackages() {}

	/**
	 * Returns a promise that resolves to a Map<urlKey, Array<TargetRef>>
	 * indexing every loaded callable found in the registry-wide packages.pb.
	 * The urlKey is the slash-form load coordinate (e.g.
	 * "@rules_go/go/def.bzl/go_binary") used by the /targets Trie router.
	 * @returns {!Promise<*>}
	 */
	getRuleUsageIndex() {}

	/**
	 * Returns a promise that resolves to the lazily-fetched BazelFlagDb.
	 * Memoized; the underlying network fetch happens at most once.
	 * @returns {!Promise<*>}
	 */
	getBazelFlagDb() {}

	/**
	 * Returns the registry-data refresh poller. Settings UI reads/writes
	 * its mode; the app listens to its CHANGE event to reveal the header
	 * indicator and (in Auto mode) schedule a reload.
	 * @returns {*}
	 */
	getRefreshController() {}
}
exports.Application = Application;

/**
 * @param {!Component} component
 * @return {!Application}
 */
function getApplication(component) {
	return /** @type {!Application} */ (component.getApp());
}
exports.getApplication = getApplication;

/**
 * @typedef {{
 * name: string,
 * desc: string,
 * incremental: boolean,
 * onsubmit: (function(!Application,string):undefined|null),
 * onquery: (function(!Application,string):undefined|undefined),
 * inputHandler: (!InputHandler|null),
 * keyCode: (number|undefined),
 * load: (!function():!Promise<void>|undefined),
 * }}
 */
var SearchProvider;
exports.SearchProvider = SearchProvider;

/**
 * Encodes the query in a single path segment for the search router.
 * @param {string} query
 * @return {!Array<string>}
 */
function searchQueryPath(query) {
	const value = query.trim();
	return value ? [`q=${encodeURIComponent(value)}`] : [];
}
exports.searchQueryPath = searchQueryPath;

/**
 * Reads an encoded query or the older URLs with one token per segment.
 * @param {!Array<string>} path
 * @return {string}
 */
function searchQueryFromPath(path) {
	/** @type {!Array<string>} */
	const parts =
		path.length === 1 && path[0].startsWith("q=") ? [path[0].slice(2)] : path;
	return parts
		.map((part) => {
			try {
				return decodeURIComponent(part);
			} catch {
				return part;
			}
		})
		.join(" ");
}
exports.searchQueryFromPath = searchQueryFromPath;

/**
 * Interface for a component that provides an inputhandler for an autocomplete.
 *
 * @interface
 */
class Searchable {
	/**
	 * Get the metadata about this search input.
	 * @return {!SearchProvider}
	 */
	getSearchProvider() {}
}
exports.Searchable = Searchable;

/**
 * An abstract base for class that has inputhandler/autocomplete capability.
 * Used as a base class to facilitate 'instanceof' comparison.
 *
 * @abstract
 * @implements {Searchable}
 */
class SearchableSelect extends Select {
	/**
	 * @param {?dom.DomHelper=} opt_domHelper
	 */
	constructor(opt_domHelper) {
		super(opt_domHelper);
	}
}
exports.SearchableSelect = SearchableSelect;

exports.DefaultSearchHandlerName = "All";

/** Longest time to hold the main thread before yielding, in milliseconds. */
const MAX_SLICE_MS = 8;

/**
 * Returns a function to await between the steps of a long loop. It gives the
 * browser a chance to handle input and paint whenever the current slice of work
 * has used up its time budget, and is otherwise a no-op.
 * @returns {function():!Promise<void>}
 */
function createYielder() {
	let sliceStart = performance.now();
	return async () => {
		if (performance.now() - sliceStart < MAX_SLICE_MS) return;
		// nextTick rather than setTimeout: it is not throttled in hidden tabs.
		await new Promise((resolve) => nextTick(resolve));
		sliceStart = performance.now();
	};
}
exports.createYielder = createYielder;

/**
 * Decompress gzip data using DecompressionStream API.
 * @param {!Uint8Array} gzipData
 * @param {number=} maxOutputBytes
 * @returns {!Promise<!Uint8Array>}
 * @suppress {reportUnknownTypes, missingProperties, checkTypes}
 */
async function gzipDecode(gzipData, maxOutputBytes = Infinity) {
	const decompressor = new DecompressionStream("gzip");
	const input = new ReadableStream({
		/** @param {!ReadableStreamDefaultController} controller */
		start(controller) {
			controller.enqueue(gzipData);
			controller.close();
		},
	});
	const output = input.pipeThrough(decompressor);
	const reader = output.getReader();
	const chunks = [];
	let totalLength = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		totalLength += value.length;
		if (totalLength > maxOutputBytes) {
			await reader.cancel();
			throw new Error("The decompressed data exceeds the size limit.");
		}
		chunks.push(value);
	}
	const decompressed = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		decompressed.set(chunk, offset);
		offset += chunk.length;
	}
	return decompressed;
}
exports.gzipDecode = gzipDecode;
