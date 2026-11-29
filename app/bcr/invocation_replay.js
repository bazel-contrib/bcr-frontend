/** @fileoverview Invocation playback and completion timeline. */
goog.module("bcrfrontend.invocationReplay");

const { InvocationProgress, eventTimestampMillis } = goog.require(
	"bcrfrontend.invocationEvents",
);
const { formatElapsed, timestampMillis } = goog.require(
	"bcrfrontend.invocationFormat",
);
const { mnemonicColor } = goog.require("bcrfrontend.actionColors");

/** @typedef {{at: number, mnemonic: string}} */
let Completion;

/** @typedef {{start: number, end: number, ended: boolean}} */
let ReplayWindow;

/**
 * @param {!InvocationProgress} progress
 * @return {?number}
 */
function invocationStart(progress) {
	const start = progress.started && eventTimestampMillis(progress.started);
	return start && start > 0 ? start : null;
}

/**
 * Put server-side receipt times on the build's clock using BuildStarted as
 * an anchor. This avoids treating the server and builder clocks as identical.
 * @param {!InvocationProgress} progress
 * @param {?number} receivedAt
 * @return {?number}
 */
function invocationReceipt(progress, receivedAt) {
	const start = invocationStart(progress);
	return start !== null &&
		receivedAt !== null &&
		progress.startedReceivedAt !== null
		? start + Math.max(0, receivedAt - progress.startedReceivedAt)
		: null;
}

/**
 * @param {!InvocationProgress} progress
 * @param {?number} position
 * @return {number} Number of terminal chunks received by the playhead.
 */
function logChunkCountAt(progress, position) {
	const receipts = progress.logChunkReceipts;
	let low = 0;
	let high = receipts.length;
	if (position === null) return high;
	while (low < high) {
		const middle = (low + high) >>> 1;
		const time = invocationReceipt(progress, receipts[middle]) ?? Infinity;
		if (time <= position) low = middle + 1;
		else high = middle;
	}
	return low;
}

/**
 * @param {!InvocationProgress} progress
 * @param {?number=} stoppedAt
 * @return {?ReplayWindow}
 */
function invocationWindow(progress, stoppedAt = null) {
	const start = invocationStart(progress);
	if (start === null) return null;
	const finish = progress.finished && eventTimestampMillis(progress.finished);
	const ended = Boolean(progress.finished || progress.collectionEnded());
	const observed = invocationReceipt(progress, progress.frontierNow());
	const end =
		finish && finish >= start
			? finish
			: Math.max(
					start,
					observed ?? stoppedAt ?? (progress.file ? start : Date.now()),
				);
	return { start, end, ended };
}

/**
 * @param {number} span Duration in milliseconds.
 * @param {number} pixelsPerMs Distance along the timeline per millisecond.
 * @return {{interval: number, majorInterval: number}}
 */
function timeTickIntervals(span, pixelsPerMs) {
	const interval =
		pixelsPerMs >= 0.2
			? 100
			: 1000 * Math.max(1, Math.ceil(5 / (1000 * pixelsPerMs)));
	const labelStep = span < 1800 ? interval : Math.max(1000, interval);
	const majorInterval =
		labelStep * Math.max(1, Math.ceil(45 / (labelStep * pixelsPerMs)));
	return { interval, majorInterval };
}

class InvocationReplay {
	/**
	 * @param {!HTMLElement} root
	 * @param {function(?number, boolean):void} onPosition
	 */
	constructor(root, onPosition) {
		/** @private @const */ this.root_ = root;
		/** @private @const */ this.onPosition_ = onPosition;
		/** @private @const */ this.canvas_ = /** @type {!HTMLCanvasElement} */ (
			root.querySelector("canvas")
		);
		/** @private @const */ this.range_ = /** @type {!HTMLInputElement} */ (
			root.querySelector("input")
		);
		/** @private @const */ this.readout_ = /** @type {!HTMLElement} */ (
			root.querySelector("output")
		);
		/** @private @const */ this.rail_ = /** @type {!HTMLElement} */ (
			this.range_.parentElement
		);
		/** @private @const */ this.play_ = this.button("play");
		/** @private @const */ this.pause_ = this.button("pause");
		/** @private @const */ this.restart_ = this.button("restart");
		/** @private @type {?InvocationProgress} */ this.progress_ = null;
		/** @private @type {?ReplayWindow} */ this.window_ = null;
		/** @private @type {?number} */ this.stoppedAt_ = null;
		/** @private @type {?number} */ this.position_ = null;
		/** @private @type {!Array<!Completion>} */ this.events_ = [];
		/** @private @type {!Array<!Completion>} */ this.log_ = [];
		/** @private */ this.eventIndex_ = 0;
		/** @private */ this.playing_ = false;
		/** @private */ this.liveTimer_ = 0;
		/** @private */ this.frame_ = 0;
		/** @private */ this.frameTime_ = 0;
		/** @private */ this.viewStart_ = 0;
		/** @private @type {?number} */ this.viewSpan_ = null;
		/** @private */ this.followEnd_ = true;
		/** @private @type {!Map<number, number>} */ this.pointers_ = new Map();
		/** @private */ this.dragStart_ = 0;
		/** @private */ this.panning_ = false;
		/** @private */ this.scrubbing_ = false;
	}

	/**
	 * @param {string} action
	 * @return {!HTMLButtonElement}
	 */
	button(action) {
		return /** @type {!HTMLButtonElement} */ (
			this.root_.querySelector('[data-replay="' + action + '"]')
		);
	}

	/** @return {!HTMLInputElement} */
	range() {
		return this.range_;
	}

	/** @return {?number} */
	position() {
		return this.position_;
	}

	reset() {
		this.viewStart_ = 0;
		this.viewSpan_ = null;
		this.followEnd_ = true;
		this.pointers_.clear();

		this.stop();
		this.progress_ = null;
		this.window_ = null;
		this.position_ = null;
		this.events_ = [];
		this.log_ = [];
		this.eventIndex_ = 0;
		this.root_.hidden = true;
	}

	stop() {
		this.stopFrame_();
		clearInterval(this.liveTimer_);
		this.liveTimer_ = 0;
	}

	/** @private */
	stopFrame_() {
		this.playing_ = false;
		cancelAnimationFrame(this.frame_);
		this.frame_ = 0;
		this.frameTime_ = 0;
	}

	/** @param {!Array<!Completion>} completions */
	setLog(completions) {
		this.log_ = completions;
		this.draw();
	}

	/**
	 * @param {!InvocationProgress} progress
	 * @param {?number} stoppedAt
	 */
	update(progress, stoppedAt) {
		this.progress_ = progress;
		this.stoppedAt_ = stoppedAt;
		const clock = invocationWindow(progress, stoppedAt);
		this.window_ = clock;
		this.root_.hidden = !clock;
		if (!clock) return;
		if (
			this.position_ !== null &&
			(this.position_ < clock.start || this.position_ >= clock.end)
		) {
			this.stopFrame_();
			this.position_ = this.position_ < clock.start ? clock.start : null;
			this.onPosition_(this.position_, false);
		}
		for (; this.eventIndex_ < progress.history.length; this.eventIndex_++) {
			const mark = progress.history[this.eventIndex_];
			const action = mark.event?.getAction();
			if (!action) continue;
			const end = timestampMillis(action.getEndTime());
			const at =
				end && end >= clock.start
					? end
					: invocationReceipt(progress, mark.receivedAt);
			if (at !== null) this.events_.push({ at, mnemonic: action.getType() });
		}
		if (clock.ended || stoppedAt !== null) {
			clearInterval(this.liveTimer_);
			this.liveTimer_ = 0;
		} else if (!this.liveTimer_) {
			this.liveTimer_ = setInterval(() => this.refreshLive_(), 200);
		}
		this.draw();
		this.updateControls_();
	}

	/** @private */
	refreshLive_() {
		if (!this.progress_) return;
		this.window_ = invocationWindow(this.progress_, this.stoppedAt_);
		this.draw();
		this.updateControls_();
	}

	/**
	 * @private
	 * @return {{start: number, end: number}}
	 */
	viewport_() {
		const clock = this.window_;
		const total = clock ? clock.end - clock.start : 0;
		const span = Math.min(total, this.viewSpan_ ?? total);
		const left = this.followEnd_
			? total - span
			: Math.min(this.viewStart_, total - span);
		return { start: left, end: left + span };
	}

	fit() {
		this.stopFrame_();
		this.viewSpan_ = null;
		this.viewStart_ = 0;
		this.followEnd_ = true;
		this.draw();
		this.updateControls_();
	}

	/**
	 * @param {number} factor
	 * @param {number=} anchor A fractional position across the current viewport.
	 */
	zoom(factor, anchor) {
		const clock = this.window_;
		if (!clock || clock.end <= clock.start) return;
		const total = clock.end - clock.start;
		const view = this.viewport_();
		const span = view.end - view.start;
		const offset = (this.position_ ?? clock.end) - clock.start;
		const fraction =
			anchor ??
			(offset >= view.start && offset <= view.end
				? (offset - view.start) / span
				: 0.5);
		const size = Math.max(Math.min(100, total), Math.min(total, span * factor));
		if (size >= total) {
			this.fit();
			return;
		}
		this.viewSpan_ = size;
		this.setViewport_(view.start + fraction * (span - size), total);
	}

	/**
	 * @private
	 * @param {number} left
	 * @param {number} total
	 */
	setViewport_(left, total) {
		this.stopFrame_();
		const right = Math.max(0, total - (this.viewSpan_ ?? total));
		this.viewStart_ = Math.max(0, Math.min(right, left));
		this.followEnd_ = this.viewStart_ >= right;
		this.draw();
		this.updateControls_();
	}

	/** @private @param {number} delta */
	pan_(delta) {
		const clock = this.window_;
		if (!clock || this.viewSpan_ === null) return;
		const view = this.viewport_();
		this.setViewport_(view.start + delta, clock.end - clock.start);
	}

	/**
	 * @private
	 * @param {number} x
	 * @return {number}
	 */
	fraction_(x) {
		const rect = this.range_.getBoundingClientRect();
		return Math.max(0, Math.min(1, (x - rect.left) / Math.max(1, rect.width)));
	}

	/** @param {!WheelEvent} event */
	wheel(event) {
		event.preventDefault();
		const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 200 : 1;
		if (
			!event.ctrlKey &&
			(event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY))
		) {
			const view = this.viewport_();
			this.pan_(
				((event.deltaX || event.deltaY) * unit * (view.end - view.start)) /
					Math.max(1, this.range_.clientWidth),
			);
		} else
			this.zoom(
				Math.exp((event.deltaY * unit) / 420),
				this.fraction_(event.clientX),
			);
	}

	/** @param {!PointerEvent} event */
	pointerDown(event) {
		if (event.button !== 0) return;
		event.preventDefault();
		this.range_.focus();
		this.range_.setPointerCapture(event.pointerId);
		if (!this.pointers_.size) {
			this.dragStart_ = event.clientX;
			this.panning_ = false;
			const clock = this.window_;
			const view = this.viewport_();
			const span = view.end - view.start;
			const head = clock ? (this.position_ ?? clock.end) - clock.start : -1;
			const nearHead =
				head >= view.start &&
				head <= view.end &&
				span > 0 &&
				Math.abs(this.fraction_(event.clientX) - (head - view.start) / span) *
					this.range_.clientWidth <=
					(event.pointerType === "touch" ? 18 : 10);
			this.scrubbing_ = this.viewSpan_ === null || nearHead;
		} else {
			this.scrubbing_ = false;
			this.panning_ = true;
		}
		this.pointers_.set(event.pointerId, event.clientX);
	}

	/** @param {!PointerEvent} event */
	pointerMove(event) {
		const previous = this.pointers_.get(event.pointerId);
		if (previous === undefined) return;
		const x = event.clientX;
		this.pointers_.set(event.pointerId, x);
		const view = this.viewport_();
		if (this.pointers_.size === 2) {
			this.panning_ = true;
			this.pointers_.forEach((other, id) => {
				if (id === event.pointerId) return;
				const oldGap = Math.abs(other - previous);
				const newGap = Math.abs(other - x);
				if (oldGap < 5 || newGap < 5) return;
				const midpoint = (other + previous) / 2;
				this.zoom(oldGap / newGap, this.fraction_(midpoint));
				const next = this.viewport_();
				this.pan_(
					((previous - x) * (next.end - next.start)) /
						(2 * Math.max(1, this.range_.clientWidth)),
				);
			});
			return;
		}
		if (this.scrubbing_) {
			this.seekPointer_(x);
			return;
		}
		if (!this.panning_ && Math.abs(x - this.dragStart_) < 4) return;
		const from = this.panning_ ? previous : this.dragStart_;
		this.panning_ = true;
		this.pan_(
			((from - x) * (view.end - view.start)) /
				Math.max(1, this.range_.clientWidth),
		);
	}

	/**
	 * @param {!PointerEvent} event
	 * @param {boolean} commit
	 */
	pointerEnd(event, commit) {
		if (
			!this.pointers_.delete(event.pointerId) ||
			!commit ||
			this.panning_ ||
			this.pointers_.size
		)
			return;
		this.seekPointer_(event.clientX);
	}

	/** @private @param {number} x */
	seekPointer_(x) {
		const view = this.viewport_();
		this.seekTo_(view.start + this.fraction_(x) * (view.end - view.start));
	}

	play() {
		const clock = this.window_;
		if (!clock || this.playing_) return;
		const view = this.viewport_();
		if (
			this.position_ === null ||
			this.position_ >= clock.start + view.end ||
			this.position_ < clock.start + view.start
		)
			this.position_ = clock.start + view.start;
		this.playing_ = true;
		this.onPosition_(this.position_, true);
		this.updateControls_();
		this.frame_ = requestAnimationFrame((now) => this.advance_(now));
	}

	pause() {
		this.stopFrame_();
		this.updateControls_();
	}

	restart() {
		const clock = this.window_;
		if (!clock) return;
		this.position_ = clock.start + this.viewport_().start;
		this.onPosition_(this.position_, true);
		this.frameTime_ = 0;
		this.updateControls_();
	}

	latest() {
		this.pause();
		this.position_ = null;
		this.followEnd_ = true;
		this.draw();
		this.onPosition_(null, false);
		this.updateControls_();
	}

	seek() {
		this.seekTo_(Number(this.range_.value));
	}

	/** @private @param {number} offset */
	seekTo_(offset) {
		const clock = this.window_;
		if (!clock) return;
		this.stopFrame_();
		const at = Math.min(clock.end, clock.start + offset);
		this.position_ = at >= clock.end ? null : at;
		this.onPosition_(this.position_, false);
		this.updateControls_();
	}

	/** @private @param {number} now */
	advance_(now) {
		const clock = this.window_;
		if (!clock || this.position_ === null || !this.playing_) return;
		const stop = Math.min(clock.end, clock.start + this.viewport_().end);
		this.position_ = Math.min(
			stop,
			this.position_ + (this.frameTime_ ? now - this.frameTime_ : 0),
		);
		this.frameTime_ = now;
		if (this.position_ >= stop) {
			if (this.position_ >= clock.end) this.position_ = null;
			this.stopFrame_();
		}
		this.onPosition_(this.position_, false);
		this.updateControls_();
		if (this.playing_)
			this.frame_ = requestAnimationFrame((time) => this.advance_(time));
	}

	/** @private */
	updateControls_() {
		const clock = this.window_;
		if (!clock) return;
		const total = Math.max(0, clock.end - clock.start);
		const offset = Math.max(0, (this.position_ ?? clock.end) - clock.start);
		this.play_.disabled = this.playing_ || !total;
		this.pause_.disabled = !this.playing_;
		this.restart_.disabled = !total;
		this.range_.disabled = !total;
		const view = this.viewport_();
		const span = view.end - view.start;
		this.range_.min = String(Math.floor(view.start));
		this.range_.max = String(Math.ceil(view.end));
		this.range_.value = String(Math.round(offset));
		this.rail_.classList.toggle(
			"bes-replay-playhead-outside",
			offset < view.start || offset > view.end,
		);
		this.rail_.style.setProperty(
			"--bes-playhead",
			(span
				? Math.max(0, Math.min(100, ((offset - view.start) / span) * 100))
				: 0) + "%",
		);
		const label = formatElapsed(offset) + " / " + formatElapsed(total);
		this.readout_.textContent = label;
		this.range_.setAttribute("aria-valuetext", label);
		this.button("latest").hidden = this.position_ === null && this.followEnd_;
		this.button("fit").disabled = this.viewSpan_ === null;
	}

	draw() {
		const clock = this.window_;
		if (!clock) return;
		const width = this.canvas_.clientWidth;
		if (!width) return;
		const height = this.canvas_.clientHeight;
		const dpr = window.devicePixelRatio || 1;
		this.canvas_.width = Math.max(1, Math.round(width * dpr));
		this.canvas_.height = Math.max(1, Math.round(height * dpr));
		const ctx = /** @type {?CanvasRenderingContext2D} */ (
			this.canvas_.getContext("2d")
		);
		if (!ctx) return;
		ctx.scale(dpr, dpr);
		const view = this.viewport_();
		const span = Math.max(1, view.end - view.start);
		const styles = getComputedStyle(this.root_);
		ctx.fillStyle = styles.color;
		ctx.font = "11px monospace";
		const pixelsPerMs = width / span;
		const { interval, majorInterval } = timeTickIntervals(span, pixelsPerMs);
		for (
			let time = Math.ceil(view.start / interval) * interval;
			time <= view.end;
			time += interval
		) {
			const x = Math.min(width - 1, (time - view.start) * pixelsPerMs);
			const labeled = time % majorInterval === 0;
			const major = time % 1000 === 0;
			ctx.globalAlpha = major ? 0.63 : 0.29;
			ctx.fillRect(x, 0, 1, major ? 9 : 5);
			if (labeled)
				ctx.fillText(time / 1000 + "s", Math.min(x + 3, width - 34), 19);
		}
		ctx.globalAlpha = 0.9;
		/** @type {!Array<!Completion>} */
		const completions = this.events_.concat(this.log_);
		for (const { at, mnemonic } of completions) {
			const offset = at - clock.start;
			if (offset < view.start || offset > view.end) continue;
			const x = Math.min(width - 2, (offset - view.start) * pixelsPerMs);
			ctx.fillStyle = mnemonicColor(mnemonic);
			ctx.fillRect(x, 22, 2, height - 22);
		}
	}
}

exports = {
	timeTickIntervals,
	Completion,
	InvocationReplay,
	invocationReceipt,
	logChunkCountAt,
	invocationStart,
	invocationWindow,
};
