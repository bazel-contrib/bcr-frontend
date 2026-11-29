import { maxCacheBytes } from "./blob-cache.js";
import { runAction } from "./runner.js";
import {
  BrowserWorker, defaultInputLimitMiB, SchedulerRequestError, schedulerError, schedulerFetch, schedulerJSON,
  type WorkerOptions, type WorkerStats,
} from "./worker.js";

const dash = "—";

function workerPreferences() {
  let inputLimit = defaultInputLimitMiB;
  let autoJoin = false;
  let autoRejoin = true;
  try {
    // Keep these storage keys in sync with app/bcr/tool_settings.js for standalone worker tabs.
    const savedLimit = Number(localStorage.getItem("bcr.tools.remote-worker-input-limit"));
    if (Number.isSafeInteger(savedLimit) && savedLimit >= 1 && Number.isSafeInteger(savedLimit * 1024 * 1024)) {
      inputLimit = savedLimit;
    }
    autoJoin = localStorage.getItem("bcr.tools.remote-worker-auto-join") === "1";
    autoRejoin = localStorage.getItem("bcr.tools.remote-worker-auto-rejoin") !== "0";
  } catch {
    // Storage may be disabled. Keep the worker usable with defaults.
  }
  return { inputLimit, autoJoin, autoRejoin };
}

function byteSize(bytes: number | undefined): string {
  if (bytes === undefined) return dash;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function enroll(params: URLSearchParams, signal: AbortSignal) {
  const invitation = params.get("invite");
  const pool = params.get("pool");
  const origin = params.get("origin");
  if (!invitation || !pool || !origin || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(pool)) {
    throw new Error("The browser pool invite is incomplete. Open a new link from the pool page.");
  }
  const url = new URL(origin);
  if (url.origin !== origin || (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("The browser pool invite needs an HTTPS or loopback scheduler origin");
  }
  const response = await schedulerFetch(url.origin + "/api/remote-execution/worker/browser-enroll/" + encodeURIComponent(pool), {
    method: "POST", headers: { Authorization: `Bearer ${invitation}` }, signal,
    cache: "no-store", redirect: "error", credentials: "omit",
  });
  if (!response.ok) throw schedulerError("Enrollment failed", response.status);
  const result = await schedulerJSON<{ workerId: string; token: string }>(response);
  return { origin, ...result };
}

export async function mountRemoteWorker(root: HTMLElement, lifetime?: AbortSignal): Promise<void> {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const initialInvite = fragment.has("invite") ? fragment : undefined;
  if (initialInvite) history.replaceState(null, "", location.pathname + location.search);
  const response = await fetch(new URL("../worker-panel.html", import.meta.url), { signal: lifetime });
  if (!response.ok) throw new Error("Could not load the Browser Tab Worker panel");
  const template = document.createElement("template");
  template.innerHTML = await response.text();
  lifetime?.throwIfAborted();
  root.replaceChildren(template.content);
  const field = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-worker="${name}"]`)!;
  const testButton = field<HTMLButtonElement>("test");
  const stopButton = field<HTMLButtonElement>("stop");
  const status = field("status");
  const form = field<HTMLFormElement>("join");
  const joinButton = field<HTMLButtonElement>("join-button");
  const inputLimit = form.querySelector<HTMLInputElement>('[name="input-limit"]')!;
  const preferences = workerPreferences();
  inputLimit.value = String(preferences.inputLimit);
  const cacheInputs = form.querySelector<HTMLInputElement>('[name="cache-inputs"]')!;
  const autoRejoin = form.querySelector<HTMLInputElement>('[name="auto-rejoin"]')!;
  autoRejoin.checked = preferences.autoRejoin;
  let onStop: (() => void) | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  let latest: WorkerStats | undefined;
  let pendingRender = 0;

  if (initialInvite) {
    const pool = initialInvite.get("pool");
    field("title").textContent = pool ? `Join ${pool}` : "Join a browser pool";
    field("invite-label").hidden = true;
    field("pool-help").hidden = true;
    field("manual").hidden = true;
  }

  const identity = field("identity");
  const actionPanel = field("action");
  const phases = [...actionPanel.querySelectorAll<HTMLElement>("[data-worker-phase]")];
  const idle = field("idle");
  const operation = field<HTMLAnchorElement>("operation");
  const command = field("command");
  const elapsed = field("elapsed");
  const digest = field("digest");
  const instance = field("instance");
  const inputBytes = field("input-bytes");
  const inputFiles = field("input-files");
  const memoryAllocated = field("memory-allocated");
  const memoryUsed = field("memory-used");
  const cacheSize = field("cache-size");
  const cacheFiles = field("cache-files");
  const cacheRequests = field("cache-requests");
  const cacheSaved = field("cache-saved");

  function updateElapsed(startedAt: number) {
    elapsed.textContent = `${Math.floor((Date.now() - startedAt) / 1000)} s`;
  }

  function renderStats() {
    pendingRender = 0;
    const poolId = latest?.poolId;
    const action = latest?.action;
    const cache = latest?.cache;
    identity.hidden = !poolId;
    identity.textContent = latest ? `Pool ${latest.poolId} · Worker ${latest.workerId}` : "";
    actionPanel.hidden = !action;
    idle.hidden = Boolean(action);
    if (action) {
      const currentPhase = phases.findIndex(step => step.dataset.workerPhase === action.phase);
      phases.forEach((step, index) => {
        step.classList.toggle("worker-phase-done", index < currentPhase);
        if (index === currentPhase) step.setAttribute("aria-current", "step");
        else step.removeAttribute("aria-current");
      });
      digest.textContent = action.digest;
      instance.textContent = action.instanceName || "Default";
      updateElapsed(action.startedAt);
      const id = action.operationName?.split("/").at(-1);
      operation.hidden = !id;
      if (id) operation.href = `/tools/remote-execution/pools/${encodeURIComponent(poolId!)}/operations/${encodeURIComponent(id)}`;
      command.hidden = !action.argv;
      command.textContent = action.argv?.map(arg => JSON.stringify(arg)).join(" ") ?? "";
    }
    inputBytes.textContent = action ? `${byteSize(action.inputBytes)} / ${inputLimit.value} MiB` : dash;
    inputFiles.textContent = action?.inputFiles.toLocaleString() ?? dash;
    memoryAllocated.textContent = action?.memory ? `${action.memory.allocatedMiB} MiB` : dash;
    memoryUsed.textContent = byteSize(action?.memory?.usedBytes);
    cacheSize.textContent = cache?.available ? `${byteSize(cache.storedBytes)} / ${byteSize(maxCacheBytes)}`
      : cache ? (cacheInputs.checked ? "Unavailable" : "Disabled") : dash;
    cacheFiles.textContent = cache?.storedFiles?.toLocaleString() ?? dash;
    cacheRequests.textContent = cache?.available ? `${cache.hits.toLocaleString()} / ${cache.misses.toLocaleString()}` : dash;
    cacheSaved.textContent = byteSize(cache?.available ? cache.reusedBytes : undefined);
  }

  async function guestImage(signal: AbortSignal): Promise<string | undefined> {
    const url = new URL("../guest.img", import.meta.url);
    const response = await fetch(url, { method: "HEAD", signal });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`Guest image check failed with HTTP ${response.status}`);
    return response.headers.get("Content-Type") === "application/octet-stream" ? url.href : undefined;
  }

  function start(stop: () => void) {
    onStop = stop;
    clock = setInterval(() => {
      if (latest?.action) updateElapsed(latest.action.startedAt);
    }, 1000);
    stopButton.disabled = false;
    joinButton.disabled = true;
    inputLimit.disabled = true;
    cacheInputs.disabled = true;
    autoRejoin.disabled = true;
    testButton.disabled = true;
  }

  function finish() {
    onStop = undefined;
    clearInterval(clock);
    stopButton.disabled = true;
    joinButton.disabled = false;
    inputLimit.disabled = false;
    cacheInputs.disabled = false;
    autoRejoin.disabled = false;
    testButton.disabled = false;
  }

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (onStop) return;
    const fields = new FormData(form);
    const inputLimitMiB = inputLimit.valueAsNumber;
    const tokenInput = form.elements.namedItem("token") as HTMLInputElement;
    tokenInput.value = "";
    (form.elements.namedItem("invite") as HTMLInputElement).value = "";
    latest = undefined;
    renderStats();
    const connection = new AbortController();
    let worker: BrowserWorker | undefined;
    let registered = false;
    start(() => {
      connection.abort();
      stopButton.disabled = true;
      if (worker) {
        worker.stop();
        status.textContent = "Leaving after the current action…";
      }
    });
    status.textContent = "Checking guest support…";
    try {
      const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(30_000)]);
      const distro = await guestImage(signal);
      const check = await runAction({ argv: ["/bin/uname", "-m"], inputs: [], outputs: [] }, signal, distro);
      if (check.exitCode || new TextDecoder().decode(check.stdout).trim() !== "aarch64") {
        throw new Error("Linux ARM64 self-check failed");
      }
      const inviteLink = String(fields.get("invite") ?? "").trim();
      const invite = initialInvite || (inviteLink ? new URLSearchParams(new URL(inviteLink).hash.slice(1)) : undefined);
      let credentials: Pick<WorkerOptions, "origin" | "workerId" | "token"> | undefined;
      let retryDelay = 1000;
      while (!connection.signal.aborted) {
        status.textContent = "Connecting…";
        const attemptStarted = performance.now();
        try {
          credentials ??= invite
            ? await enroll(invite, AbortSignal.any([connection.signal, AbortSignal.timeout(20_000)]))
            : {
              origin: String(fields.get("origin")), workerId: String(fields.get("workerId")).trim(),
              token: String(fields.get("token")),
            };
          connection.signal.throwIfAborted();
          worker = new BrowserWorker(
            { ...credentials, distro, inputLimitMiB, cacheInputs: fields.has("cache-inputs") },
            message => { if (!connection.signal.aborted) status.textContent = message; },
            stats => {
              registered = true;
              latest = stats;
              if (!pendingRender) pendingRender = requestAnimationFrame(renderStats);
            },
          );
          await worker.run();
          break;
        } catch (error) {
          worker = undefined;
          if (connection.signal.aborted) break;
          if (!fields.has("auto-rejoin") || !(error instanceof SchedulerRequestError && error.retryable)) throw error;
          latest = undefined;
          if (!pendingRender) pendingRender = requestAnimationFrame(renderStats);
          if (performance.now() - attemptStarted >= 30_000) retryDelay = 1000;
          status.textContent = `${error.message}. Rejoining in ${retryDelay / 1000} s…`;
          const jitter = Math.floor(Math.random() * 250);
          const wait = AbortSignal.any([connection.signal, AbortSignal.timeout(retryDelay + jitter)]);
          await new Promise<void>(resolve => wait.addEventListener("abort", () => resolve(), { once: true }));
          retryDelay = Math.min(retryDelay * 2, 30_000);
        }
      }
      status.textContent = registered ? "Left pool." : "Stopped.";
    } catch (error) {
      status.textContent = connection.signal.aborted ? "Stopped." : String(error);
    } finally {
      finish();
    }
  };

  testButton.onclick = async () => {
    const active = new AbortController();
    start(() => active.abort());
    status.textContent = "Booting Linux…";
    const started = performance.now();
    try {
      const result = await runAction({
        argv: ["/bin/sh", "-c", 'uname -m; ./script "$1" >result; chmod +x result; printf diagnostic >&2; exit 7',
          "self-test", "two words; literal"],
        cwd: "sub",
        environment: { PATH: "/bin:/usr/bin", CHECK: "declared environment" },
        directories: ["sub"],
        inputs: [
          { path: "sub/script", executable: true,
            bytes: new TextEncoder().encode('#!/bin/sh\nprintf "%s\\n" "$CHECK" "$1"; cat alias\n') },
          { path: "sub/input", bytes: new TextEncoder().encode("symlink input\n") },
        ],
        symlinks: [{ path: "sub/alias", target: "input" }],
        outputs: ["result"],
      }, AbortSignal.any([active.signal, AbortSignal.timeout(45_000)]), undefined, ({ message }) => {
        status.textContent = message + "…";
      });
      const decoder = new TextDecoder();
      if (result.exitCode !== 7 || decoder.decode(result.stdout).trim() !== "aarch64" ||
          decoder.decode(result.stderr) !== "diagnostic" || !result.outputs[0]?.executable ||
          decoder.decode(result.outputs[0].bytes) !== "declared environment\ntwo words; literal\nsymlink input\n") {
        throw new Error(`Unexpected guest result (exit ${result.exitCode}): ${decoder.decode(result.stderr)}`);
      }
      status.textContent = `Self-test passed in ${Math.round(performance.now() - started)} ms.`;
    } catch (error) {
      status.textContent = active.signal.aborted ? "Stopped." : String(error);
    } finally {
      finish();
    }
  };

  stopButton.onclick = () => onStop?.();
  lifetime?.addEventListener("abort", () => {
    onStop?.();
    clearInterval(clock);
    cancelAnimationFrame(pendingRender);
  }, { once: true });

  finish();
  if (preferences.autoJoin && initialInvite?.get("invite") && initialInvite.get("pool") && initialInvite.get("origin")) {
    form.requestSubmit();
  }
}

Object.assign(window, { bcrMountRemoteWorker: mountRemoteWorker });
const standalone = document.querySelector<HTMLElement>("[data-worker-entry]");
if (standalone) {
  void mountRemoteWorker(standalone).catch(error => {
    standalone.textContent = error instanceof Error ? error.message : String(error);
  });
}
