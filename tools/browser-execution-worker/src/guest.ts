import { signalWithTimeout } from "./abort.js";
import { compareNames, maxOutputBytes, maxOutputDepth, maxOutputNodes, type GuestOutputNode } from "./output-tree.js";

const sdkPath = "../vendor/unkernel/web.mjs";

export interface InputFile {
  path: string;
  bytes: Uint8Array;
  executable?: boolean;
}

export interface GuestAction {
  argv: string[];
  cwd?: string;
  environment?: Record<string, string>;
  inputs: InputFile[];
  directories?: string[];
  symlinks?: { path: string; target: string }[];
  outputs: string[];
}

export interface GuestMemory {
  allocatedMiB: number;
  usedBytes?: number;
}

export type GuestPhase = "prepare" | "execute" | "collect";
export interface GuestProgress {
  message: string;
  phase?: GuestPhase;
}

export interface GuestResult {
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
  outputs: { path: string; bytes: Uint8Array; executable: boolean }[];
  outputDirectories?: { path: string; children: GuestOutputNode[] }[];
  outputSymlinks?: { path: string; target: string }[];
}

function workspacePath(path: string): string {
  if (path.includes("\0") || path.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error(`Invalid workspace path: ${path}`);
  }
  return `/${path}`;
}

function checkSymlink(path: string, target: string) {
  if (!target || target.startsWith("/") || target.includes("\0")) {
    throw new Error("Invalid symlink target");
  }
  let depth = path.slice(1).split("/").length - 1;
  for (const part of target.split("/")) {
    if (part === "..") {
      if (--depth < 0) throw new Error("Symlink target escapes the workspace");
    } else if (part && part !== ".") {
      depth++;
    }
  }
}

// Leave room in the 64 KiB kwtty OPEN frame for the session headers.
const guestCommandFrameLimit = 48 * 1024;
const actionCommandLimit = 2 * 1024 * 1024;

function shellArgument(value: string) {
  if (value.includes("\0")) throw new Error("Invalid action argument");
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export async function runGuestAction(
  action: GuestAction,
  signal: AbortSignal,
  distro?: string,
  progress?: (progress: GuestProgress) => void,
  memory?: (sample: GuestMemory) => void,
  executionTimeoutMs?: number,
): Promise<GuestResult> {
  if (!action.argv.length || !action.argv[0]) throw new Error("Action has no executable");
  progress?.({ message: "Loading Unkernel SDK", phase: "prepare" });
  const { checkSupport, createKernel, MemoryFs }: typeof import("unkernel/web") = await import(sdkPath);
  const support = await checkSupport();
  if (!support.ok) {
    const reason = support.problems.join("; ");
    if (!support.jspi) {
      throw new Error(`The Linux guest requires WebAssembly JSPI. Use Safari 27+, Firefox 153+, or a recent Chromium browser. ${reason}`);
    }
    throw new Error(reason);
  }
  signal.throwIfAborted();

  const workspace = new MemoryFs();
  for (const path of action.directories ?? []) workspace.mkdirp(workspacePath(path));
  for (const input of action.inputs) {
    const mode = input.executable ? 0o555 : 0o444;
    workspace.writeFile(workspacePath(input.path), input.bytes, { mode });
  }
  for (const link of action.symlinks ?? []) {
    const path = workspacePath(link.path);
    checkSymlink(path, link.target);
    workspace.writeLink(path, link.target);
  }

  const cwd = action.cwd ? workspacePath(action.cwd) : "";
  const paths = action.outputs.map(path => path ? cwd + workspacePath(path) : cwd || "/");
  for (const path of paths) {
    const parent = path.slice(0, path.lastIndexOf("/"));
    if (parent) workspace.mkdirp(parent);
  }
  progress?.({ message: "Loading guest", phase: "prepare" });
  const vm = await createKernel({ cpus: 1, memoryMiB: 256, distro, net: undefined });
  const stopSampling = new AbortController();
  let pendingSample: Promise<void> | undefined;
  const sample = () => {
    if (!memory || pendingSample) return;
    const signal = signalWithTimeout(stopSampling.signal, 1000);
    pendingSample = vm.exec("/bin/cat", ["/proc/meminfo"], { signal, timeout: 1000 }).then(result => {
      const available = /^MemAvailable:\s+(\d+) kB/m.exec(result.stdout);
      const total = /^MemTotal:\s+(\d+) kB/m.exec(result.stdout);
      if (available && total) {
        memory({ allocatedMiB: vm.memoryMiB, usedBytes: Math.max(0, Number(total[1]) - Number(available[1])) * 1024 });
      }
    }).catch(() => {}).finally(() => { pendingSample = undefined; });
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    signal.throwIfAborted();
    memory?.({ allocatedMiB: vm.memoryMiB });
    progress?.({ message: "Mounting workspace", phase: "prepare" });
    await vm.mount("/work", workspace, { timeout: 20_000 });
    signal.throwIfAborted();
    const environment = Object.entries(action.environment ?? {}).map(([name, value]) => {
      if (!name || name.includes("=") || name.includes("\0") || value.includes("\0")) {
        throw new Error("Invalid action environment variable");
      }
      return `${name}=${value}`;
    });
    // The SDK supplies guest login defaults. env -i gives the action its declared environment.
    const args = [...environment, ...action.argv];
    const encoder = new TextEncoder();
    const bytes = args.reduce((total, value) => {
      if (value.includes("\0")) throw new Error("Invalid action argument");
      // Include per-value kwtty framing and space for quoting large values.
      return total + encoder.encode(value).length + 8;
    }, 0);
    if (bytes > actionCommandLimit) throw new Error("Action arguments and environment exceed the guest limit");
    let executable = "env";
    let argumentsToRun = ["-i", ...args];
    if (bytes > guestCommandFrameLimit) {
      const control = new MemoryFs();
      const launch = "exec env -i " + args.map(shellArgument).join(" ") + "\n";
      control.writeFile("/launch", launch, { mode: 0o400 });
      await vm.mount("/.bcr-action", control, { timeout: 20_000 });
      executable = "/bin/sh";
      argumentsToRun = ["/.bcr-action/launch"];
    }
    progress?.({ message: "Running guest command", phase: "execute" });
    if (memory) {
      sample();
      timer = setInterval(sample, 2000);
    }
    const commandSignal = executionTimeoutMs === undefined ? signal : signalWithTimeout(signal, executionTimeoutMs);
    const result = await vm.exec(executable, argumentsToRun, {
      cwd: `/work${cwd}`,
      user: "root",
      encoding: "buffer",
      maxBuffer: 2 << 20,
      signal: commandSignal,
      timeout: executionTimeoutMs,
    }).catch(error => {
      commandSignal.throwIfAborted();
      throw error;
    });
    commandSignal.throwIfAborted();
    if (result.exitCode === null) throw new Error(`Guest process ended with signal ${result.signal}`);

    progress?.({ message: "Reading guest outputs", phase: "collect" });
    const outputs: GuestResult["outputs"] = [];
    const outputDirectories: NonNullable<GuestResult["outputDirectories"]> = [];
    const outputSymlinks: NonNullable<GuestResult["outputSymlinks"]> = [];
    let outputBytes = result.stdout.length + result.stderr.length;
    let outputNodes = 0;

    const collect = (path: string, name: string, depth: number): GuestOutputNode | undefined => {
      const attributes = workspace.stat(path);
      if (!attributes) return;
      if (++outputNodes > maxOutputNodes || depth > maxOutputDepth) throw new Error("Action output tree exceeds browser limits");
      if (attributes.type === "file") {
        outputBytes += attributes.size ?? 0;
        if (outputBytes > maxOutputBytes) throw new Error("Action exceeds the browser output limit");
        return { name, type: "file", bytes: workspace.readFile(path), executable: Boolean((attributes.mode ?? 0) & 0o111) };
      }
      if (attributes.type === "symlink") {
        const target = workspace.readlink(path);
        checkSymlink(path, target);
        return { name, type: "symlink", target };
      }
      const prefix = path.endsWith("/") ? path : path + "/";
      const children = workspace.list(path).sort(compareNames).map(child => {
        const entry = collect(prefix + child, child, depth + 1);
        if (!entry) throw new Error("Missing entry in action output directory");
        return entry;
      });
      return { name, type: "directory", children };
    };

    for (const [index, path] of paths.entries()) {
      const declared = action.outputs[index];
      const entry = collect(path, declared, 0);
      if (!entry) continue;
      if (entry.type === "file") outputs.push({ path: declared, bytes: entry.bytes, executable: entry.executable });
      if (entry.type === "directory") outputDirectories.push({ path: declared, children: entry.children });
      if (entry.type === "symlink") outputSymlinks.push({ path: declared, target: entry.target });
    }
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, outputs, outputDirectories, outputSymlinks };
  } finally {
    clearInterval(timer);
    stopSampling.abort();
    await pendingSample;
    progress?.({ message: "Stopping guest" });
    await vm.stop();
  }
}
