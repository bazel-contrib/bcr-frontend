goog.module("bcrfrontend.clipboard");

const dom = goog.require("goog.dom");

/**
 * @param {string} text
 * @return {boolean}
 * @suppress {reportUnknownTypes} The legacy clipboard command returns a boolean.
 */
function copyToClipboard(text) {
	const el = dom.createDom(dom.TagName.TEXTAREA);
	el.value = text; // Set its value to the string that you want copied
	el.setAttribute("readonly", ""); // Make it readonly to be tamper-proof
	el.style.position = "absolute";
	el.style.left = "-9999px"; // Move outside the screen to make it invisible
	document.body.appendChild(el); // Append the <textarea> element to the HTML document
	const selected =
		document.getSelection().rangeCount > 0 // Check if there is any content selected previously
			? document
					.getSelection()
					.getRangeAt(0) // Store selection if found
			: null; // Mark as false to know no selection existed before
	el.select(); // Select the <textarea> content
	try {
		return /** @type {boolean} */ (document.execCommand("copy"));
	} finally {
		document.body.removeChild(el);
		if (selected) {
			document.getSelection().removeAllRanges();
			document.getSelection().addRange(selected);
		}
	}
}
exports.copyToClipboard = copyToClipboard;
