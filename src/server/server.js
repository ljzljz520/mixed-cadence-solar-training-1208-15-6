#!/usr/bin/env node
// Zero-dependency static file server for the window viewer.
//
//   node src/server/server.js [--port 4173] [--data-dir data] [--web-dir src/web]
//
// Serves the UI and the built data/ artifacts. Only GET/HEAD; the returned
// Content-Type is fixed per extension and path traversal outside the served
// roots is rejected.

import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return fallback;
  return process.argv[at + 1] ?? fallback;
}

const PORT = Number(arg("port", process.env.PORT ?? 4173));
const DATA_DIR = resolve(ROOT, arg("data-dir", "data"));
const WEB_DIR = resolve(ROOT, arg("web-dir", "src/web"));

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function within(base, target) {
  const rel = normalize(target).slice(normalize(base).length);
  return normalize(target).startsWith(normalize(base)) && !rel.startsWith("..");
}

function serveFile(res, path, method) {
  let st;
  try {
    st = statSync(path);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
    return;
  }
  if (!st.isFile()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
    return;
  }
  const type = TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type, "content-length": st.size, "cache-control": "no-store" });
  if (method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(path).pipe(res);
}

const server = createServer((req, res) => {
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" });
    res.end();
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }

  // /data/* is served from the data directory; everything else from web.
  if (pathname.startsWith("/data/")) {
    const target = resolve(DATA_DIR, "." + pathname.slice("/data".length));
    if (!within(DATA_DIR, target)) {
      res.writeHead(403);
      res.end();
      return;
    }
    serveFile(res, target, method);
    return;
  }

  const rel = pathname === "/" ? "/index.html" : pathname;
  const target = resolve(WEB_DIR, "." + rel);
  if (!within(WEB_DIR, target)) {
    res.writeHead(403);
    res.end();
    return;
  }
  serveFile(res, target, method);
});

server.listen(PORT, () => {
  console.log(`window viewer: http://localhost:${PORT}/  (data: ${DATA_DIR})`);
});
