import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import {
  type BlockLook,
  blockDrawList,
  blockPayload,
  cssPaint,
  type Device,
  dashboardDrawList,
  renderedHeading,
  type Theme,
  themeFor,
} from "@hatchmark/render/index.js";
import { readTitles } from "@hatchmark/render/text.js";
import {
  type PageState,
  pickApplies,
  resolvePageState,
  type StateProblem,
} from "../compiler/page-state.js";
import { closestMatch, createReport, type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { usedGeographies } from "../geo/index.js";
import {
  API_INDEX,
  API_TYPES,
  type ApiDashboard,
  type ApiIndex,
  apiDashboardFile,
} from "./api-files.js";

export const API_PATH = "/api/v1";
export const EMBED_PATH = "/embed/v1";
export const ALLOWED_ORIGINS_ENV = "HATCHMARK_ALLOWED_ORIGINS";

/** Body caches stop growing here; a new build starts them over. */
const CACHE_BYTES = 64 * 1024 * 1024;

/** Computations that wait for their turn behind the one running, and how long each may wait. */
export const COMPUTE_QUEUE = 8;
export const COMPUTE_WAIT_MS = 10_000;

/**
 * Runs one computation at a time, in arrival order. Undefined when the queue is full or the wait
 * passes its limit. A computation is synchronous, so the next starts only after the event loop has
 * served what arrived meanwhile.
 */
export function computeGate(queue = COMPUTE_QUEUE, waitMs = COMPUTE_WAIT_MS) {
  let busy = false;
  const waiting: (() => boolean)[] = [];
  const release = () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) if (next()) return;
    busy = false;
  };
  return async <T>(work: () => T): Promise<{ value: T } | undefined> => {
    if (busy) {
      if (waiting.length >= queue) return undefined;
      const deadline = performance.now() + waitMs;
      const started = await new Promise<boolean>((resolve) => {
        const go = () => {
          clearTimeout(timer);
          const admitted = performance.now() <= deadline;
          resolve(admitted);
          return admitted;
        };
        const timer = setTimeout(() => {
          const at = waiting.indexOf(go);
          if (at !== -1) waiting.splice(at, 1);
          resolve(false);
        }, waitMs);
        waiting.push(go);
      });
      if (!started) return undefined;
    } else busy = true;
    try {
      return { value: work() };
    } finally {
      setImmediate(release);
    }
  };
}

const BUSY: Problem = {
  status: 503,
  code: "HM6007",
  message: `serve computes one custom range or set of values at a time, and ${COMPUTE_QUEUE} more are already waiting or this one waited ${COMPUTE_WAIT_MS / 1000} seconds`,
  headers: { "retry-after": "5" },
};

/** Whether a raw request target names a . or .. path segment, written plainly or escaped. */
export function hasDotSegment(target: string): boolean {
  const pathname = target.split(/[?#]/, 1)[0] ?? "";
  return pathname.split(/[/\\]/).some((part) => /^(?:\.|%2e){1,2}$/i.test(part));
}

export interface ApiView {
  /** The directory of the last good build, or undefined before the first one. */
  current(): string | undefined;
  /** The generation id of that build. */
  build(): string | undefined;
  freshness(): { updatedAt: string; staleAt?: string; late: boolean } | undefined;
}

interface Meta {
  build: string | undefined;
  freshness: ReturnType<ApiView["freshness"]>;
}

export interface ApiToken {
  name: string;
  digest: Buffer;
}

/** Parses the origins allowed to read /api/v1 with the viewer's cookies, comma separated. */
export function parseAllowedOrigins(text: string | undefined): string[] | string {
  const origins: string[] = [];
  for (const raw of (text ?? "").split(",")) {
    const item = raw.trim();
    if (item === "") continue;
    if (!URL.canParse(item) || new URL(item).origin !== item.toLowerCase() || item === "null")
      return `"${item}" is not an origin: write the scheme, host and any port, such as https://app.example.com, with no path or trailing slash`;
    origins.push(item.toLowerCase());
  }
  return origins;
}

interface Problem {
  status: number;
  code: Diagnostic["code"];
  message: string;
  expected?: string[];
  input?: string;
  headers?: Record<string, string>;
}

function report({ code, message, expected, input }: Problem): string {
  const match = input !== undefined && expected ? closestMatch(input, expected) : undefined;
  const diagnostic: Diagnostic = {
    code,
    severity: "error",
    message,
    ...(expected ? { expected } : {}),
    ...(match ? { help: `did you mean "${match}"?` } : {}),
    docs: docsCommand(code),
  };
  return JSON.stringify(createReport([diagnostic]));
}

const notFound = (message: string, expected?: string[], input?: string): Problem => ({
  status: 404,
  code: "HM0002",
  message,
  ...(expected ? { expected } : {}),
  ...(input === undefined ? {} : { input }),
});

const NO_PARAMETERS: Problem = {
  status: 400,
  code: "HM0002",
  message: "this route takes no parameters",
};

const fromState = (problem: StateProblem): Problem => ({
  status: problem.code === "HM6008" ? 501 : 400,
  ...problem,
});

interface Loaded {
  dir: string;
  index: ApiIndex;
  dashboards: Map<string, ApiDashboard>;
  bodies: Map<string, { body: string; etag: string }>;
  bytes: number;
}

const etagOf = (body: string) =>
  `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;

function bearerName(header: string | undefined, tokens: readonly ApiToken[]): string | undefined {
  const match = /^Bearer[ \t]+([A-Za-z0-9\-._~+/]+=*)[ \t]*$/i.exec(header ?? "");
  if (match === null) return undefined;
  const hashed = createHash("sha256")
    .update(match[1] as string)
    .digest();
  let found: string | undefined;
  for (const token of tokens) if (timingSafeEqual(token.digest, hashed)) found = token.name;
  return found;
}

function bareParams(search: string): Set<string> {
  const bare = new Set<string>();
  for (const part of search.replace(/^\?/, "").split("&"))
    if (part !== "" && !part.includes("=")) {
      try {
        bare.add(decodeURIComponent(part.replaceAll("+", " ")));
      } catch {}
    }
  return bare;
}

const SIZE = /^[1-9][0-9]{1,3}$/;

function drawOptions(
  device: string,
  width: string,
): { width: number; device: Device } | { problem: Problem } {
  if (!SIZE.test(width) || Number(width) < 200 || Number(width) > 2400)
    return {
      problem: {
        status: 400,
        code: "HM0002",
        message: "the width must be a whole number of pixels from 200 to 2400",
        input: width,
      },
    };
  if (device !== "phone" && device !== "desktop")
    return {
      problem: {
        status: 400,
        code: "HM0002",
        message: `${device} is not a device the draw list lays out for`,
        expected: ["phone", "desktop"],
        input: device,
      },
    };
  return { width: Number(width), device };
}

/**
 * The read-only API on hatchmark serve: the dashboards of the last good build and the payload of
 * each block in any state the build reached, under /api/v1 behind the operator's gateway, and the
 * same routes under /embed/v1 for holders of a server token. Returns false for other paths.
 */
export function createApi(
  view: ApiView,
  options: {
    tokens: readonly ApiToken[];
    allowedOrigins: readonly string[];
    /** Called once per /embed/v1 request served, with the server token's name when it had one. */
    log?: (entry: { path: string; status: number; token: string | null }) => void;
    gate?: ReturnType<typeof computeGate>;
  },
) {
  let loaded: Loaded | undefined;
  const gate = options.gate ?? computeGate();

  const load = async (dir: string): Promise<Loaded | undefined> => {
    if (loaded?.dir === dir) return loaded;
    const text = await readFile(path.join(dir, ...API_INDEX.split("/")), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (text === undefined) return undefined;
    loaded = { dir, index: JSON.parse(text), dashboards: new Map(), bodies: new Map(), bytes: 0 };
    return loaded;
  };

  const dashboard = async (state: Loaded, name: string): Promise<ApiDashboard | undefined> => {
    if (!state.index.dashboards.some((d) => d.name === name)) return undefined;
    const known = state.dashboards.get(name);
    if (known !== undefined) return known;
    const file = path.join(state.dir, ...apiDashboardFile(name).split("/"));
    const page: ApiDashboard = JSON.parse(await readFile(file, "utf8"));
    if (loaded === state) state.dashboards.set(name, page);
    return page;
  };

  const answer = async (
    state: Loaded,
    route: string[],
    params: URLSearchParams,
    bare: Set<string>,
    meta: Meta,
  ): Promise<{ value: unknown } | { problem: Problem }> => {
    const names = state.index.dashboards.map((d) => d.name);
    if (route.length === 1 && route[0] === "dashboards") {
      if ([...params.keys()].length > 0) return { problem: NO_PARAMETERS };
      const dashboards = await Promise.all(
        state.index.dashboards.map(async (d) => ({
          ...d,
          blocks: (await dashboard(state, d.name))?.data.blocks.length ?? 0,
        })),
      );
      return { value: { dashboards } };
    }
    const kind = route.length === 2 ? "dashboard" : route[2];
    const blockDraw = kind === "blocks" && route[4] === "draw" && route.length === 7;
    const pageDraw = kind === "draw" && route.length === 5;
    if (
      route[0] !== "dashboards" ||
      !(kind === "dashboard" || pageDraw || blockDraw || (kind === "blocks" && route.length === 4))
    )
      return { problem: notFound(`${API_PATH}/${route.join("/")} is not an API route`) };
    const name = route[1] as string;
    const page = await dashboard(state, name);
    if (page === undefined)
      return { problem: notFound(`there is no dashboard "${name}"`, names, name) };
    const look: BlockLook = { palette: state.index.palette };
    const theme = themeFor(look.palette);
    const draw =
      pageDraw || blockDraw ? drawOptions(...(route.slice(-2) as [string, string])) : undefined;
    if (draw !== undefined && "problem" in draw) return draw;
    if (kind === "dashboard") {
      if ([...params.keys()].length > 0) return { problem: NO_PARAMETERS };
      return { value: dashboardInfo(page, theme) };
    }
    const first = resolvePageState(page, params, bare, false);
    const computed =
      "deferred" in first
        ? await gate(() => resolvePageState(page, params, bare))
        : { value: first };
    if (computed === undefined) return { problem: BUSY };
    const resolved = computed.value;
    if ("problem" in resolved) return { problem: fromState(resolved.problem) };
    if (pageDraw && draw !== undefined)
      return { value: dashboardDrawList(resolved.data, { ...draw, theme }) };
    const id = route[3] as string;
    const block = resolved.data.blocks.find((b) => b.id === id);
    if (block === undefined)
      return {
        problem: notFound(
          `dashboard "${name}" has no block "${id}"`,
          resolved.data.blocks.map((b) => b.id),
          id,
        ),
      };
    if (draw === undefined && resolved.data.asOf === undefined)
      return {
        problem: notFound(`dashboard "${name}" reads no data, so block "${id}" has no payload`),
      };
    if (draw !== undefined) {
      const list = blockDrawList(block, resolved.data, { ...draw, theme });
      return list
        ? { value: list }
        : {
            problem: {
              status: 400,
              code: "HM0002",
              message: `block "${id}" is a ${block.type}, which has no draw list yet`,
              input: "draw",
            },
          };
    }
    const picks = {
      applies: (pick: string, key: string) => pickApplies(page, params, bare, pick, key),
      label: (pick: string) => page.segments?.crossfilter?.find((c) => c.id === pick)?.label,
    };
    if (!("deferred" in first)) return { value: payloadOf(resolved, id, look, meta, picks) };
    const payload = await gate(() => payloadOf(resolved, id, look, meta, picks));
    return payload ?? { problem: BUSY };
  };

  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const embed = url.pathname === EMBED_PATH || url.pathname.startsWith(`${EMBED_PATH}/`);
    const api = url.pathname === API_PATH || url.pathname.startsWith(`${API_PATH}/`);
    if (!embed && !api) return false;
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-cache",
    };
    if (embed) {
      headers["access-control-allow-origin"] = "*";
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...headers,
          "access-control-allow-methods": "GET, HEAD",
          "access-control-allow-headers": "authorization",
          "access-control-max-age": "600",
        });
        res.end();
        return true;
      }
    } else if (options.allowedOrigins.length > 0) {
      headers.vary = "Origin";
      const origin = req.headers.origin?.toLowerCase();
      if (origin !== undefined && options.allowedOrigins.includes(origin)) {
        headers["access-control-allow-origin"] = origin;
        headers["access-control-allow-credentials"] = "true";
      }
    }
    const send = (status: number, body: string, extra: Record<string, string> = {}) => {
      res.writeHead(status, { ...headers, ...extra });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    const fail = (problem: Problem) => send(problem.status, report(problem), problem.headers);
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(405, report({ status: 405, code: "HM0002", message: "the API is read-only: use GET" }), {
        allow: embed ? "GET, HEAD, OPTIONS" : "GET, HEAD",
      });
      return true;
    }
    const token = embed ? bearerName(req.headers.authorization, options.tokens) : undefined;
    if (embed)
      res.once("finish", () =>
        options.log?.({ path: url.pathname, status: res.statusCode, token: token ?? null }),
      );
    if (embed && token === undefined) {
      fail({
        status: 401,
        code: "HM6001",
        message: `${EMBED_PATH} needs an Authorization: Bearer header with a server token`,
        headers: { "www-authenticate": "Bearer" },
      });
      return true;
    }
    let route: string[];
    try {
      route = url.pathname
        .slice((embed ? EMBED_PATH : API_PATH).length)
        .split("/")
        .filter((p) => p !== "")
        .map((p) => decodeURIComponent(p));
    } catch {
      fail({ status: 400, code: "HM0002", message: "the path has a malformed percent-escape" });
      return true;
    }
    const dir = view.current();
    const meta: Meta = { build: view.build(), freshness: view.freshness() };
    const state = dir === undefined ? undefined : await load(dir);
    if (state === undefined) {
      fail({
        status: 503,
        code: "HM6004",
        message:
          dir === undefined
            ? "no build has finished successfully yet"
            : "the build being served was made by a version of Hatchmark without the API; the next build adds it",
        headers: { "retry-after": "30" },
      });
      return true;
    }
    if (route.length === 1 && route[0] === "types.d.ts") {
      if ([...url.searchParams.keys()].length > 0) {
        fail(NO_PARAMETERS);
        return true;
      }
      const types = await readFile(path.join(state.dir, ...API_TYPES.split("/")), "utf8").catch(
        () => undefined,
      );
      if (types === undefined) {
        fail({
          status: 404,
          code: "HM0002",
          message: "the build being served has no types.d.ts; the next build adds it",
        });
        return true;
      }
      const etag = etagOf(types);
      const text = { "content-type": "text/plain; charset=utf-8", etag };
      if (req.headers["if-none-match"]?.split(/\s*,\s*/).includes(etag)) {
        res.writeHead(304, { ...headers, ...text });
        res.end();
        return true;
      }
      send(200, types, text);
      return true;
    }
    const params = url.searchParams;
    const key = JSON.stringify([
      route,
      [...params].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      [...bareParams(url.search)].sort(),
      meta.build ?? null,
      meta.freshness ?? null,
    ]);
    let cached = state.bodies.get(key);
    if (cached === undefined) {
      const answered = await answer(state, route, params, bareParams(url.search), meta);
      if ("problem" in answered) {
        fail(answered.problem);
        return true;
      }
      const body = JSON.stringify(answered.value);
      cached = { body, etag: etagOf(body) };
      if (loaded === state && state.bytes + body.length <= CACHE_BYTES) {
        state.bodies.set(key, cached);
        state.bytes += body.length;
      }
    }
    if (req.headers["if-none-match"]?.split(/\s*,\s*/).includes(cached.etag)) {
      res.writeHead(304, { ...headers, etag: cached.etag });
      res.end();
      return true;
    }
    send(200, cached.body, { etag: cached.etag });
    return true;
  };
}

function payloadOf(
  resolved: PageState,
  id: string,
  look: BlockLook,
  { build, freshness }: Meta,
  picks: {
    applies: (pick: string, key: string) => boolean;
    label: (pick: string) => string | undefined;
  },
) {
  const blocks = resolved.data.blocks.map((block) => {
    if (block.id !== id || !("pick" in block) || block.pick === undefined) return block;
    const { pick } = block;
    const keys = pick.keys.map((key) => (key !== null && picks.applies(pick.id, key) ? key : null));
    const label = picks.label(pick.id);
    if (keys.some((key) => key !== null))
      return { ...block, pick: { ...pick, keys, ...(label === undefined ? {} : { label }) } };
    const { pick: _, ...unpicked } = block;
    return unpicked;
  });
  const payload = blockPayload({ ...resolved.data, blocks }, id, look, {
    geographies: usedGeographies(resolved.data.blocks),
    ...(resolved.picks ? { picks: resolved.picks } : {}),
    ...(resolved.cleared ? { cleared: resolved.cleared } : {}),
  });
  return {
    ...payload,
    ...(build === undefined ? {} : { build }),
    ...(freshness === undefined ? {} : { freshness }),
  };
}

function dashboardInfo(page: ApiDashboard, theme: Theme) {
  const { data, segments } = page;
  const titled: DashboardData = readTitles(data);
  const ctx = { data: titled, theme, paint: cssPaint };
  const selects = data.selectFilters?.map((f) => ({
    ...f,
    options: segments?.selects?.find((s) => s.id === f.id)?.options.map((o) => o.key) ?? [],
    ...(segments?.selects?.find((s) => s.id === f.id)?.listed ? { listed: true } : {}),
  }));
  return {
    name: data.name,
    title: data.title,
    ...(data.description === undefined ? {} : { description: data.description }),
    filters: {
      ...(data.periodFilter ? { period: data.periodFilter } : {}),
      ...(data.grainFilter ? { grain: data.grainFilter } : {}),
      ...(data.segmentFilter ? { segments: data.segmentFilter } : {}),
      ...(selects?.length ? { selects } : {}),
      ...(segments?.crossfilter?.length
        ? {
            picks: segments.crossfilter.map((c) => ({
              id: c.id,
              label: c.label,
              blocks: c.blocks,
              options: c.options.map((o) => o.key),
            })),
          }
        : {}),
    },
    blocks: titled.blocks.map((block) => ({
      id: block.id,
      kind: block.type,
      heading: renderedHeading(block, ctx),
      span: block.span,
      height: block.height ?? "default",
      idFromPosition: page.positional.includes(block.id),
    })),
  };
}
