import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [, , outputPath, compilerPath, ...files] = process.argv;
const output = resolve(outputPath);
const scratch = mkdtempSync(join(tmpdir(), "browser-worker-"));
try {
  for (let index = 0; index < files.length; index += 2) {
    const [source, destination] = files.slice(index, index + 2);
    const target = join(scratch, destination);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }

  const compile = spawnSync(process.execPath, [resolve(compilerPath), "--project", "tsconfig.json"], {
    cwd: scratch,
    stdio: "inherit",
  });
  if (compile.error) throw compile.error;
  if (compile.status !== 0) throw new Error("TypeScript compilation failed");

  mkdirSync(output, { recursive: true });
  for (const asset of ["index.html", "worker-panel.html", "style.css", "qr.mjs", "qrcode.mjs", "dist"]) {
    cpSync(join(scratch, asset), join(output, asset), { recursive: true });
  }
  const sdk = join(scratch, "node_modules", "unkernel");
  const vendor = join(output, "vendor", "unkernel");
  function copyRuntime(source, target) {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const input = join(source, entry.name);
      const destination = join(target, entry.name);
      if (entry.isDirectory()) copyRuntime(input, destination);
      else if (/\.(?:mjs|wasm)$/.test(entry.name) || entry.name.startsWith("LICENSE")) {
        copyFileSync(input, destination);
      }
    }
  }
  copyRuntime(join(sdk, "dist"), vendor);
  for (const name of readdirSync(sdk).filter(name => name.startsWith("LICENSE"))) {
    copyFileSync(join(sdk, name), join(vendor, name));
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
