export function signalWithTimeout(signal: AbortSignal, milliseconds: number): AbortSignal {
  if (signal.aborted) return signal;
  const timeout = AbortSignal.timeout(milliseconds);
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);

  const combined = new AbortController();
  const options = { once: true, signal: combined.signal };
  signal.addEventListener("abort", () => combined.abort(signal.reason), options);
  timeout.addEventListener("abort", () => combined.abort(timeout.reason), options);
  return combined.signal;
}
