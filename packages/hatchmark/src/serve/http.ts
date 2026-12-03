import { type FileHandle, lstat, open, readdir, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream";
import { API_DIR } from "./api-files.js";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

export const STATUS_FILE = "_hatchmark/status.json";

/**
 * The one path prefix that serves only the immutable scripts and fonts an embedded chart loads,
 * none of which holds dashboard data, so a gateway may let it through without a session.
 */
export const PUBLIC_PREFIX = "/_hatchmark/static/";
const PUBLIC_FILE = /^[A-Za-z0-9-]+\.[0-9a-f]{10}\.(js|woff2)$/;

/** The stable address of the <hatchmark-chart> script, redirecting to the current build's file. */
export const ELEMENTS_ALIAS = `${PUBLIC_PREFIX}elements.js`;
const ELEMENTS_FILE = /^hatchmark-elements\.[0-9a-f]{10}\.js$/;

export interface ServeView {
  /** The directory of the last good build, or undefined before the first one. */
  current(): string | undefined;
  /** The directory that keeps hashed assets of earlier builds. */
  assets(): string;
  /** Health, schedule and run history, with error codes but no diagnostic messages. */
  status(): unknown;
  /** The viewer status the pages read for their freshness banner. */
  publicStatus(): unknown;
}

function send(
  res: ServerResponse,
  code: number,
  type: string,
  body: string,
  headers: Record<string, string> = {},
) {
  res.writeHead(code, { "content-type": type, "x-content-type-options": "nosniff", ...headers });
  res.end(res.req.method === "HEAD" ? undefined : body);
}

function json(res: ServerResponse, code: number, value: unknown) {
  send(res, code, TYPES[".json"] as string, `${JSON.stringify(value, null, 2)}\n`, {
    "cache-control": "no-store",
  });
}

const NOT_READY = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="30"><title>Dashboards are not ready yet</title>
<style>body{font:14px/20px system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 24px;color:#222}@media (prefers-color-scheme:dark){body{background:#111;color:#ddd}}h1{font-size:18px;font-weight:600}</style></head>
<body><h1>Dashboards are not ready yet</h1><p>No build has finished successfully yet. This page reloads every 30 seconds.</p><p>If it stays here, whoever runs this server can see why in its logs.</p></body></html>
`;

const insideApi = (relative: string) =>
  `${relative}/`.toLowerCase().startsWith(`${API_DIR.toLowerCase()}/`);

async function openInside(
  root: string,
  file: string,
): Promise<{ handle: FileHandle; size: number } | undefined> {
  const handle = await open(file, "r").catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const [opened, realRoot, real] = await Promise.all([
      handle.stat(),
      realpath(root),
      realpath(file),
    ]);
    const named = await lstat(real);
    const relative = path.relative(realRoot, real);
    const parts = relative.split(path.sep);
    if (
      opened.isFile() &&
      named.isFile() &&
      named.dev === opened.dev &&
      named.ino === opened.ino &&
      !path.isAbsolute(relative) &&
      parts[0] !== ".." &&
      !insideApi(parts.join("/"))
    )
      return { handle, size: opened.size };
  } catch {}
  await handle.close();
  return undefined;
}

async function onlyDashboard(dir: string): Promise<string | undefined> {
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name !== "_hatchmark")
    .map((e) => e.name);
  return names.length === 1 ? names[0] : undefined;
}

export function createHandler(view: ServeView) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, TYPES[".txt"] as string, "Method not allowed\n", { allow: "GET, HEAD" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const current = view.current();
    if (url.pathname === "/healthz") return json(res, 200, { ok: true });
    if (url.pathname === "/readyz")
      return json(res, current ? 200 : 503, { ready: current !== undefined });
    if (url.pathname === "/status") return json(res, 200, view.status());
    if (url.pathname === `/${STATUS_FILE}`) return json(res, 200, view.publicStatus());
    if (current === undefined) {
      send(res, 503, TYPES[".html"] as string, NOT_READY, {
        "cache-control": "no-store",
        "retry-after": "30",
      });
      return;
    }
    let relative: string;
    try {
      relative = decodeURIComponent(url.pathname);
    } catch {
      send(res, 400, TYPES[".txt"] as string, "Bad request\n");
      return;
    }
    const shared = relative.startsWith(PUBLIC_PREFIX)
      ? relative.slice(PUBLIC_PREFIX.length)
      : undefined;
    if (shared !== undefined && relative !== ELEMENTS_ALIAS && !PUBLIC_FILE.test(shared)) {
      send(res, 404, TYPES[".txt"] as string, "Not found\n");
      return;
    }
    const parts =
      shared === undefined ? relative.split("/").filter((p) => p !== "") : ["_hatchmark", shared];
    if (
      relative.includes("\0") ||
      parts.some((p) => p === ".." || p === "." || p.includes("\\")) ||
      insideApi(parts.join("/"))
    ) {
      send(res, 404, TYPES[".txt"] as string, "Not found\n");
      return;
    }
    if (relative === ELEMENTS_ALIAS) {
      const name = (
        await readdir(path.join(current, "_hatchmark")).catch(() => [] as string[])
      ).find((n) => ELEMENTS_FILE.test(n));
      if (name === undefined) {
        send(res, 404, TYPES[".txt"] as string, "Not found\n");
        return;
      }
      send(res, 302, TYPES[".txt"] as string, "", {
        location: `./${name}`,
        "cache-control": "no-cache",
        "access-control-allow-origin": "*",
      });
      return;
    }
    let root = current;
    let file = path.join(root, ...parts);
    let info = await stat(file).catch(() => undefined);
    if (info?.isDirectory()) {
      if (!url.pathname.endsWith("/")) {
        send(res, 301, TYPES[".txt"] as string, "", { location: `${url.pathname}/${url.search}` });
        return;
      }
      file = path.join(file, "index.html");
      info = await stat(file).catch(() => undefined);
      if (info === undefined && parts.length === 0) {
        const only = await onlyDashboard(current);
        if (only !== undefined) {
          send(res, 302, TYPES[".txt"] as string, "", {
            location: `/${encodeURIComponent(only)}/${url.search}`,
          });
          return;
        }
      }
    }
    const hashed = parts[0] === "_hatchmark" && /\.[0-9a-f]{10}\.[a-z0-9]+$/.test(file);
    if (!info?.isFile() && hashed && parts.length === 2) {
      root = view.assets();
      file = path.join(root, parts[1] as string);
      info = await stat(file).catch(() => undefined);
    }
    const opened = info?.isFile() ? await openInside(root, file) : undefined;
    if (opened === undefined) {
      send(res, 404, TYPES[".txt"] as string, "Not found\n");
      return;
    }
    const type = TYPES[path.extname(file)] ?? "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      "content-length": String(opened.size),
      "x-content-type-options": "nosniff",
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      ...(hashed ? { "access-control-allow-origin": "*" } : {}),
    });
    if (req.method === "HEAD") {
      await opened.handle.close();
      res.end();
      return;
    }
    const body = opened.handle.createReadStream();
    if (res.destroyed) {
      body.destroy();
      return;
    }
    pipeline(body, res, () => {});
  };
}
