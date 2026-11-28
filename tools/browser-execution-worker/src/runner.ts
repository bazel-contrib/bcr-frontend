import type { GuestAction, GuestMemory, GuestProgress, GuestResult } from "./guest.js";

export function runAction(action: GuestAction, signal: AbortSignal, distro?: string, progress?: (progress: GuestProgress) => void, memory?: (sample: GuestMemory) => void): Promise<GuestResult> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./guest-worker.js", import.meta.url), { type: "module" });
  return new Promise<GuestResult>((resolve, reject) => {
    function abort() {
      finish();
      reject(signal.reason);
    }
    function finish() {
      signal.removeEventListener("abort", abort);
      worker.terminate();
    }
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = (event: MessageEvent<{ result?: GuestResult; error?: string; progress?: GuestProgress; memory?: GuestMemory }>) => {
      if (event.data.progress) {
        progress?.(event.data.progress);
        return;
      }
      if (event.data.memory) {
        memory?.(event.data.memory);
        return;
      }
      finish();
      if (event.data.result) resolve(event.data.result);
      else reject(new Error(event.data.error ?? "Guest worker stopped without a result"));
    };
    worker.onerror = event => {
      finish();
      reject(new Error(event.message || "Guest worker failed to start"));
    };
    try {
      worker.postMessage({ action, distro });
    } catch (error) {
      finish();
      reject(error);
    }
  });
}
