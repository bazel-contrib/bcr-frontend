import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import lock from "./package-lock.json" with { type: "json" };

const image = process.env.BCR_BROWSER_GUEST_IMAGE;
const files = new Map([
  ["/", "./index.html"],
  ["/worker-panel.html", "./worker-panel.html"],
  ["/style.css", "./style.css"],
]);
const types = new Map([
  ["html", "text/html; charset=utf-8"],
  ["css", "text/css; charset=utf-8"],
  ["js", "text/javascript; charset=utf-8"],
  ["mjs", "text/javascript; charset=utf-8"],
  ["wasm", "application/wasm"],
]);

createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  const isImage = path === "/guest.img" && Boolean(image);
  const source = files.get(path) ??
    (/^\/dist\/[\w-]+\.js$/.test(path) ? `.${path}` : undefined) ??
    (/^\/vendor\/unkernel\/(?:_chunks\/)?[\w.-]+\.(?:mjs|wasm)$/.test(path)
      ? path.replace("/vendor/unkernel/", "./node_modules/unkernel/dist/") : undefined);
  if ((!source && !isImage) || !["GET", "HEAD"].includes(request.method)) {
    response.writeHead(404).end();
    return;
  }
  const file = isImage ? image : new URL(source, import.meta.url);
  const sdkAsset = path.startsWith("/vendor/unkernel/");
  const etag = sdkAsset ? JSON.stringify(lock.packages["node_modules/unkernel"].version) : undefined;
  const cache = etag ? { "Cache-Control": "no-cache", ETag: etag } : { "Cache-Control": "no-store" };
  try {
    const data = await stat(file);
    if (!data.isFile()) {
      response.writeHead(404).end();
      return;
    }
    const { size } = data;
    if (isImage) {
      serveImage(request, response, file, size);
      return;
    }
    if (etag && request.headers["if-none-match"] === etag) {
      response.writeHead(304, cache).end();
      return;
    }
    response.writeHead(200, {
      ...cache,
      "Content-Length": size,
      "Content-Type": types.get(source.split(".").at(-1)),
      "X-Content-Type-Options": "nosniff",
    });
    if (request.method === "HEAD") response.end();
    else stream(file, response);
  } catch {
    response.writeHead(404).end();
  }
}).listen(Number(process.env.PORT ?? 8082), "127.0.0.1", () => {
  console.log(`Browser execution worker at http://127.0.0.1:${process.env.PORT ?? 8082}`);
});

function stream(file, response, bounds) {
  createReadStream(file, bounds).on("error", () => response.destroy()).pipe(response);
}

function serveImage(request, response, file, size) {
  const headers = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Type": "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
  };
  if (request.method === "HEAD") {
    response.writeHead(200, { ...headers, "Content-Length": size }).end();
    return;
  }
  if (!request.headers.range) {
    response.writeHead(200, { ...headers, "Content-Length": size });
    stream(file, response);
    return;
  }
  const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range);
  const start = Number(range?.[1]);
  const end = Math.min(Number(range?.[2]), size - 1);
  if (!range || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
    response.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` }).end();
    return;
  }
  response.writeHead(206, {
    ...headers,
    "Content-Length": end - start + 1,
    "Content-Range": `bytes ${start}-${end}/${size}`,
  });
  stream(file, response, { start, end });
}
