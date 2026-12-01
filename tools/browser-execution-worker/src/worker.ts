import { signalWithTimeout } from "./abort.js";
import { encodeDirectory, encodeTree, maxOutputBytes, type GuestOutputNode } from "./output-tree.js";
import { BrowserBlobCache } from "./blob-cache.js";
import type { GuestAction, GuestMemory, GuestPhase } from "./guest.js";
import { runAction } from "./runner.js";
import { decodeAction, decodeCommand, decodeDirectory, digestSize, type Digest } from "./reapi.js";

export interface WorkerOptions {
  origin: string;
  workerId: string;
  token: string;
  distro?: string;
  inputLimitMiB?: number;
  cacheInputs?: boolean;
}

interface Offer {
  leaseId: string;
  actionDigest: Digest;
  operationName?: string;
  instanceName?: string;
  executionTimeout: string;
}

export type WorkerActionPhase = "fetch" | GuestPhase | "upload" | "report";

export interface WorkerActionStats {
  operationName?: string;
  instanceName?: string;
  digest: string;
  startedAt: number;
  phase: WorkerActionPhase;
  argv?: string[];
  inputBytes: number;
  inputFiles: number;
  memory?: GuestMemory;
}

export interface WorkerStats {
  poolId: string;
  workerId: string;
  action?: WorkerActionStats;
  cache: {
    available: boolean;
    hits: number;
    misses: number;
    reusedBytes: number;
    storedBytes?: number;
    storedFiles?: number;
  };
}

const bytesPerMiB = 1024 * 1024;
export const defaultInputLimitMiB = 64;
const maxInputTreeBytes = 8 * 1024 * 1024;
const inputCacheBatchSize = 32;
const inputFetchConcurrency = 8;

export class SchedulerRequestError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly status?: number) {
    super(message);
  }
}

export async function schedulerFetch(url: URL | string, init: RequestInit) {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")) {
      throw new SchedulerRequestError("Scheduler request failed: " + error.message, true);
    }
    throw error;
  }
}

export function schedulerError(message: string, status: number, hasSession = false) {
  const retryable = status === 408 || status === 429 || status >= 500 ||
    (hasSession && (status === 401 || status === 409));
  return new SchedulerRequestError(message + " (HTTP " + status + ")", retryable, status);
}

export async function schedulerJSON<T>(response: Response): Promise<T> {
  try {
    return await response.json() as T;
  } catch (error) {
    if (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")) {
      throw new SchedulerRequestError("Scheduler response was interrupted: " + error.message, true);
    }
    throw error;
  }
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function durationMs(value: string): number {
  const ms = Number(value?.replace(/s$/, "")) * 1_000;
  if (!Number.isFinite(ms) || ms <= 0 || ms > 3_600_000) throw new Error("Invalid scheduler duration");
  return ms;
}

function segment(name: string): string {
  if (!name || name === "." || name === ".." || /[/\0]/.test(name)) throw new Error("Invalid input name");
  return name;
}

export class BrowserWorker {
  readonly #urls: URL;
  readonly #options: WorkerOptions;
  readonly #maxInputBytes: number;
  readonly #status: (status: string) => void;
  readonly #update?: (stats: WorkerStats) => void;
  readonly #stopPolling = new AbortController();
  #draining = false;
  #session = "";
  #active?: { offer: Offer; cancel: AbortController };

  constructor(options: WorkerOptions, status: (status: string) => void, update?: (stats: WorkerStats) => void) {
    const url = new URL(options.origin);
    if (url.protocol !== "https:" && !(url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
      throw new Error("Use an HTTPS scheduler or a loopback HTTP URL");
    }
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("Use the scheduler's origin, without a path or credentials");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(options.workerId) || !options.token) {
      throw new Error("Enter a valid worker ID and worker token");
    }
    const inputLimitMiB = options.inputLimitMiB ?? defaultInputLimitMiB;
    const maxInputBytes = inputLimitMiB * bytesPerMiB;
    if (!Number.isSafeInteger(inputLimitMiB) || inputLimitMiB < 1 || !Number.isSafeInteger(maxInputBytes)) {
      throw new Error("Enter a positive whole number for the input limit in MiB");
    }
    this.#maxInputBytes = maxInputBytes;
    this.#urls = new URL("/api/remote-execution/worker/", url);
    this.#options = options;
    this.#status = status;
    this.#update = update;
  }

  stop() {
    this.#draining = true;
    this.#stopPolling.abort();
  }

  async #request(path: string, method: string, body?: BodyInit, contentType?: string, signal?: AbortSignal) {
    const headers = new Headers({ Authorization: `Bearer ${this.#options.token}` });
    if (contentType) headers.set("Content-Type", contentType);
    const response = await schedulerFetch(new URL(path, this.#urls), {
      method, headers, body, signal, cache: "no-store", redirect: "error", credentials: "omit",
    });
    if (!response.ok) throw schedulerError(`Scheduler ${method} failed`, response.status, Boolean(this.#session));
    return response;
  }

  async #rpc<T>(method: string, message: object, signal = AbortSignal.timeout(20_000)): Promise<T> {
    const response = await this.#request(method, "POST", JSON.stringify(message), "application/json", signal);
    return await schedulerJSON<T>(response);
  }

  async #retryRequest<T>(method: string, message: object, signal: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await this.#rpc<T>(method, message, signalWithTimeout(signal, 20_000));
      } catch (error) {
        if (signal.aborted || !(error instanceof SchedulerRequestError) || !error.retryable ||
            error.status === 401 || error.status === 409) throw error;
        const backoff = signalWithTimeout(signal, Math.min(200 << Math.min(attempt, 5), 5000));
        if (!backoff.aborted) await new Promise<void>(resolve => backoff.addEventListener("abort", () => resolve(), { once: true }));
      }
    }
  }

  #blobPath(offer: Offer, digest: Digest) {
    return `${this.#session}/${offer.leaseId}/blobs/${digest.hash}/${digestSize(digest)}`;
  }

  async #execute(offer: Offer, signal: AbortSignal, stats: WorkerStats, actionStats: WorkerActionStats, cache: BrowserBlobCache | undefined) {
    const started = performance.now();
    let inputBytes = 0;
    let inputFileBytes = 0;
    let cachedInputBytes = 0;
    const accountInput = (digest: Digest) => {
      const size = digestSize(digest);
      inputBytes += size;
      if (inputBytes > this.#maxInputBytes) {
        const limit = this.#maxInputBytes / bytesPerMiB;
        const needed = Math.ceil(inputBytes / bytesPerMiB);
        throw new Error(`Action needs at least ${needed} MiB of inputs, exceeding this tab's ${limit} MiB limit`);
      }
      return size;
    };
    const readBlob = async (digest: Digest, size: number) => {
      signal.throwIfAborted();
      const path = this.#blobPath(offer, digest);
      const response = await this.#request(path, "GET", undefined, undefined, signal);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== size || await sha256(bytes) !== digest.hash) {
        throw new Error("CAS input did not match its digest");
      }
      signal.throwIfAborted();
      return bytes;
    };
    const fetchBlob = (digest: Digest) => readBlob(digest, accountInput(digest));

    const action = decodeAction(await fetchBlob(offer.actionDigest));
    const command = decodeCommand(await fetchBlob(action.command));
    actionStats.argv = command.argv;
    actionStats.inputBytes = inputBytes;
    this.#update?.(stats);
    const inputs: GuestAction["inputs"] = [];
    const directories: string[] = [];
    const symlinks: NonNullable<GuestAction["symlinks"]> = [];
    const workspace: GuestAction = { ...command, inputs, directories, symlinks };
    let nodes = 0;
    const files: { path: string; executable: boolean; digest: Digest; size: number; key: string }[] = [];

    const directoryKey = (digest: Digest) => `${digest.hash}:${digestSize(digest)}`;
    const tree = new Map<string, ReturnType<typeof decodeDirectory>>();
    try {
      const response = await this.#request(`${this.#session}/${offer.leaseId}/input-tree`, "GET", undefined, undefined, signal);
      if (Number(response.headers.get("Content-Length")) > maxInputTreeBytes) {
        await response.body?.cancel();
        throw new Error("Browser input tree exceeds metadata limit");
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > maxInputTreeBytes) throw new Error("Browser input tree exceeds metadata limit");
      const view = new DataView(bytes.buffer);
      const rawDirectories: Uint8Array<ArrayBuffer>[] = [];
      for (let offset = 0; offset < bytes.length;) {
        if (offset + 4 > bytes.length) throw new Error("Truncated input tree");
        const length = view.getUint32(offset);
        offset += 4;
        if (offset + length > bytes.length || rawDirectories.length >= 10_000) throw new Error("Invalid input tree");
        rawDirectories.push(bytes.subarray(offset, offset + length));
        offset += length;
      }
      for (let start = 0; start < rawDirectories.length; start += inputCacheBatchSize) {
        const batch = rawDirectories.slice(start, start + inputCacheBatchSize);
        for (const [key, dir] of await Promise.all(batch.map(async bytes => [
          `${await sha256(bytes)}:${bytes.length}`, decodeDirectory(bytes),
        ] as const))) tree.set(key, dir);
      }
    } catch (error) {
      if (!(error instanceof SchedulerRequestError) || (error.status !== 404 && error.status !== 429)) throw error;
    }
    const fetchDirectory = async (digest: Digest) => {
      if (tree.size === 0) return decodeDirectory(await fetchBlob(digest));
      const directory = tree.get(directoryKey(digest));
      if (!directory) throw new Error("Missing verified directory in browser input tree");
      accountInput(digest);
      return directory;
    };
    const pendingDirectories = [{ digest: action.inputs, base: "", depth: 0 }];
    const stage = (directory: ReturnType<typeof decodeDirectory>, base: string, depth: number) => {
      nodes += directory.files.length + directory.directories.length + directory.symlinks.length;
      if (nodes > 10_000) throw new Error("Action has too many inputs for a browser worker");
      const names = new Set<string>();
      const child = (name: string) => {
        if (names.has(name)) throw new Error("Duplicate name in CAS directory");
        names.add(name);
        return base + segment(name);
      };
      for (const file of directory.files) {
        const path = child(file.name);
        const size = accountInput(file.digest);
        inputFileBytes += size;
        const key = cache ? JSON.stringify([this.#urls.origin, stats.poolId, offer.instanceName ?? "", file.digest.hash, size]) : "";
        files.push({ path, executable: file.executable, digest: file.digest, size, key });
      }
      for (const link of directory.symlinks) {
        symlinks.push({ path: child(link.name), target: link.target });
      }
      for (const subdirectory of directory.directories) {
        const path = child(subdirectory.name);
        directories.push(path);
        if (depth === 64) throw new Error("Action input directory is nested too deeply");
        pendingDirectories.push({ digest: subdirectory.digest, base: `${path}/`, depth: depth + 1 });
      }
    };
    for (let start = 0; start < pendingDirectories.length;) {
      const batch = pendingDirectories.slice(start, start + inputFetchConcurrency);
      const results = await Promise.allSettled(batch.map(async ({ digest }) => {
        return fetchDirectory(digest);
      }));
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") throw result.reason;
        const { base, depth } = batch[index];
        stage(result.value, base, depth);
      }
      start += batch.length;
    }
    actionStats.inputBytes = inputBytes;
    for (let start = 0; start < files.length; start += inputCacheBatchSize) {
      signal.throwIfAborted();
      const batch = files.slice(start, start + inputCacheBatchSize);
      const cached = await cache?.readMany(new Map(batch.map(({ key, size }) => [key, size])));
      for (let offset = 0; offset < batch.length; offset += inputFetchConcurrency) {
        const pending = batch.slice(offset, offset + inputFetchConcurrency);
        const results = await Promise.allSettled(pending.map(async ({ path, executable, digest, size, key }) => {
          const blob = cached?.get(key);
          const buffer = await blob?.arrayBuffer().catch(() => undefined);
          let bytes = buffer && new Uint8Array(buffer);
          if (bytes && await sha256(bytes) === digest.hash) {
            stats.cache.hits++;
            stats.cache.reusedBytes += size;
            cachedInputBytes += size;
            signal.throwIfAborted();
          } else {
            bytes = await readBlob(digest, size);
            if (key) {
              stats.cache.misses++;
              await cache?.write(key, bytes);
            }
          }
          return { path, executable, bytes };
        }));
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          inputs.push(result.value);
        }
        actionStats.inputFiles += pending.length;
        this.#update?.(stats);
      }
    }
    const usage = await cache?.usage();
    stats.cache.storedBytes = usage?.bytes;
    stats.cache.storedFiles = usage?.entries;
    actionStats.phase = "prepare";
    this.#update?.(stats);
    let executionStart = performance.now();
    let collectionStart: number | undefined;
    const actionResult = await runAction(workspace, signal, this.#options.distro, ({ message, phase }) => {
      if (phase === "execute") executionStart = performance.now();
      if (phase === "collect") collectionStart = performance.now();
      this.#status(message);
      if (phase && phase !== actionStats.phase) {
        actionStats.phase = phase;
        this.#update?.(stats);
      }
    }, memory => {
      actionStats.memory = memory;
      this.#update?.(stats);
    }, durationMs(offer.executionTimeout)).catch(error => {
      if (!(error instanceof DOMException) || error.name !== "TimeoutError" || signal.aborted) throw error;
      return null;
    });
    const millis = (from: number, to: number) => Math.round(Math.max(0, to - from));
    const finishedExecution = collectionStart ?? performance.now();
    const metrics = {
      inputFetchMillis: millis(started, executionStart),
      executionMillis: millis(executionStart, finishedExecution),
      outputUploadMillis: 0,
      inputBytes: inputFileBytes,
      cachedInputBytes,
    };
    if (!actionResult) return { metrics, executionStatus: { code: 4, message: "Browser action timed out" } };

    let outputBytes = 0;
    let outputFileBytes = 0;
    const put = async (bytes: Uint8Array) => {
      outputBytes += bytes.length;
      if (outputBytes > maxOutputBytes) throw new Error("Action exceeds the browser output limit");
      const buffer = new Uint8Array(bytes);
      const digest = { hash: await sha256(buffer), sizeBytes: String(buffer.length) };
      if (bytes.length) {
        await this.#request(this.#blobPath(offer, digest), "PUT", buffer, "application/octet-stream", signal);
      }
      return digest;
    };

    const putFile = (bytes: Uint8Array) => {
      outputFileBytes += bytes.length;
      return put(bytes);
    };

    actionStats.phase = "upload";
    this.#status("Uploading action results");
    this.#update?.(stats);
    const outputFiles = [];
    for (const file of actionResult.outputs) {
      outputFiles.push({ path: file.path, digest: await putFile(file.bytes), isExecutable: file.executable });
    }

    const outputDirectories = [];
    for (const { path, children } of actionResult.outputDirectories ?? []) {
      const directories: Uint8Array[] = [];
      const known = new Set<string>();
      const archive = async (entries: GuestOutputNode[]): Promise<Uint8Array<ArrayBuffer>> => {
        const files = [], subdirectories = [], symlinks = [];
        for (const entry of entries) {
          if (entry.type === "file") {
            files.push({ name: entry.name, digest: await putFile(entry.bytes), executable: entry.executable });
          } else if (entry.type === "directory") {
            const bytes = await archive(entry.children);
            const hash = await sha256(bytes);
            if (!known.has(hash)) {
              known.add(hash);
              directories.push(bytes);
            }
            subdirectories.push({ name: entry.name, digest: { hash, sizeBytes: String(bytes.length) } });
          } else {
            symlinks.push({ name: entry.name, target: entry.target });
          }
        }
        return encodeDirectory(files, subdirectories, symlinks);
      };
      const root = await archive(children);
      outputDirectories.push({ path, treeDigest: await put(encodeTree(root, directories)) });
    }

    const stdoutDigest = actionResult.stdout.length ? await put(actionResult.stdout) : undefined;
    const stderrDigest = actionResult.stderr.length ? await put(actionResult.stderr) : undefined;
    return {
      actionResult: {
        exitCode: actionResult.exitCode, outputFiles, outputDirectories, outputSymlinks: actionResult.outputSymlinks,
        stdoutDigest, stderrDigest,
      },
      executionStatus: {},
      metrics: { ...metrics, outputBytes: outputFileBytes, outputUploadMillis: millis(finishedExecution, performance.now()) },
    };
  }

  async run() {
    const { workerId } = this.#options;
    const registered = await this.#rpc<{ sessionId: string; poolId: string; heartbeatInterval: string }>(
      "register", {
        workerId, registrationId: crypto.randomUUID(), displayName: workerId, version: "browser-pilot",
        slots: 1,
        platform: { properties: [
          { name: "OSFamily", value: "Linux" },
          { name: "Arch", value: "arm64" },
          { name: "workerRuntime", value: "browser" },
        ] },
      }, signalWithTimeout(this.#stopPolling.signal, 20_000));
    this.#session = registered.sessionId;
    const cache = this.#options.cacheInputs === false ? undefined : await BrowserBlobCache.open();
    const usage = await cache?.usage();
    const stats: WorkerStats = {
      poolId: registered.poolId,
      workerId,
      cache: { available: Boolean(cache), hits: 0, misses: 0, reusedBytes: 0, storedBytes: usage?.bytes, storedFiles: usage?.entries },
    };
    this.#update?.(stats);

    let heartbeatError: unknown;
    let heartbeatTask: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (heartbeatTask) return;
      const active = this.#active;
      heartbeatTask = this.#rpc<{ leases?: { revoke?: string }[] }>("heartbeat", {
        sessionId: this.#session, activeLeaseIds: active ? [active.offer.leaseId] : [],
      }, AbortSignal.timeout(10_000)).then(response => {
        if (response.leases?.some(lease => lease.revoke)) active?.cancel.abort();
      }).catch(error => {
        heartbeatError = error;
        active?.cancel.abort();
        this.#stopPolling.abort();
      }).finally(() => { heartbeatTask = undefined; });
    }, durationMs(registered.heartbeatInterval));

    try {
      while (!this.#draining && !heartbeatError) {
        this.#status(`Ready in ${registered.poolId}`);
        const { offer } = await this.#retryRequest<{ offer?: Offer }>("lease", {
          sessionId: this.#session, requestId: crypto.randomUUID(),
        }, this.#stopPolling.signal);
        if (!offer || this.#draining) continue;
        const lease = { sessionId: this.#session, leaseId: offer.leaseId };
        await this.#rpc("acknowledge", lease);
        const cancel = new AbortController();
        this.#active = { offer, cancel };
        const actionStats: WorkerActionStats = {
          operationName: offer.operationName, instanceName: offer.instanceName,
          digest: offer.actionDigest.hash, startedAt: Date.now(), phase: "fetch", inputBytes: 0, inputFiles: 0,
        };
        stats.action = actionStats;
        this.#update?.(stats);
        try {
          const signal = cancel.signal;
          this.#status("Fetching action inputs");
          let outcome;
          try {
            const result = await this.#execute(offer, signal, stats, actionStats, cache);
            outcome = { result };
            actionStats.phase = "report";
          } catch (error) {
            if (cancel.signal.aborted) continue;
            if (error instanceof SchedulerRequestError && error.retryable) throw error;
            const diagnostic = error instanceof Error ? error.message : String(error);
            outcome = { workerFailure: { kind: "WORKER_FAILURE_KIND_RUNNER", diagnostic: diagnostic.slice(0, 2048) } };
          }
          if (!cancel.signal.aborted) {
            this.#status("Reporting action result");
            this.#update?.(stats);
            try {
              await this.#retryRequest("complete", { ...lease, ...outcome }, cancel.signal);
            } catch (error) {
              if (!cancel.signal.aborted) throw error;
            }
          }
        } finally {
          this.#active = undefined;
          stats.action = undefined;
          this.#update?.(stats);
        }
      }
    } catch (error) {
      if (heartbeatError) throw heartbeatError;
      if (!this.#draining) throw error;
    } finally {
      clearInterval(timer);
      cache?.close();
      await heartbeatTask;
      await this.#rpc("heartbeat", { sessionId: this.#session, draining: true },
        AbortSignal.timeout(5_000)).catch(() => {});
    }
    if (heartbeatError) throw heartbeatError;
  }
}
