import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { DashboardData } from "../compiler/dashboard-data.js";
import { type PageState, resolvePageState, type StateProblem } from "../compiler/page-state.js";
import { closestMatch, createReport, type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { usedGeographies } from "../geo/index.js";
import {
  type BlockLook,
  blockDrawList,
  blockPayload,
  cardHeading,
  cssPaint,
  type Device,
  dashboardDrawList,
  type Theme,
  themeFor,
} from "../render/index.js";
import { readTitles } from "../render/text.js";
import { API_INDEX, type ApiDashboard, type ApiIndex, apiDashboardFile } from "./api-files.js";

export const API_PATH = "/api/v1";
export const EMBED_PATH = "/embed/v1";
export const ALLOWED_ORIGINS_ENV = "HATCHMARK_ALLOWED_ORIGINS";

/** Body caches stop growing here; a new build starts them over. */
const CACHE_BYTES = 64 * 1024 * 1024;

export interface ApiView {
  /** The directory of the last good build, or undefined before the first one. */
  current(): string | undefined;
  /** The generation id of that build. */
  build(): string | undefined;
  freshness(): { updatedAt: string; staleAt?: string; late: boolean } | undefined;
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
  params: URLSearchParams,
): { width: number; device: Device } | { problem: Problem } {
  const width = params.get("width");
  const device = params.get("device") ?? "phone";
  if (width === null || !SIZE.test(width) || Number(width) < 200 || Number(width) > 2400)
    return {
      problem: {
        status: 400,
        code: "HM0002",
        message: "width must be a whole number of pixels from 200 to 2400",
        input: width ?? "",
      },
    };
  if (device !== "phone" && device !== "desktop")
    return {
      problem: {
        status: 400,
        code: "HM0002",
        message: `device=${device} is not a device the draw list lays out for`,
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
  options: { tokens: readonly ApiToken[]; allowedOrigins: readonly string[] },
) {
  let loaded: Loaded | undefined;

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
    if (route[0] !== "dashboards" || route.length < 2 || route.length > 4)
      return { problem: notFound(`${API_PATH}/${route.join("/")} is not an API route`) };
    const name = route[1] as string;
    const page = await dashboard(state, name);
    if (page === undefined)
      return { problem: notFound(`there is no dashboard "${name}"`, names, name) };
    const look: BlockLook = { palette: state.index.palette };
    const theme = themeFor("west-coast", look.palette);
    const own = new URLSearchParams(params);
    const kind = route.length === 2 ? "dashboard" : route[2];
    const format = kind === "blocks" ? own.get("format") : null;
    for (const key of kind === "draw" || format === "draw"
      ? ["format", "width", "device"]
      : kind === "blocks"
        ? ["format"]
        : [])
      own.delete(key);
    if (format !== null && format !== "draw" && format !== "payload")
      return {
        problem: {
          status: 400,
          code: "HM0002",
          message: `format=${format} is not a format a block is served in`,
          expected: ["payload", "draw"],
          input: format,
        },
      };
    if (kind === "dashboard" && route.length === 2) {
      if ([...own.keys()].length > 0) return { problem: NO_PARAMETERS };
      return { value: dashboardInfo(page, theme) };
    }
    const resolved = resolvePageState(page, own, bare);
    if ("problem" in resolved) return { problem: fromState(resolved.problem) };
    if (kind === "draw" && route.length === 3) {
      const draw = drawOptions(params);
      if ("problem" in draw) return draw;
      return { value: dashboardDrawList(resolved.data, { ...draw, theme }) };
    }
    if (kind !== "blocks" || route.length !== 4)
      return { problem: notFound(`${API_PATH}/${route.join("/")} is not an API route`) };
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
    if (format === "draw") {
      const draw = drawOptions(params);
      if ("problem" in draw) return draw;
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
    return { value: payloadOf(resolved, id, look, view) };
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
    if (embed && bearerName(req.headers.authorization, options.tokens) === undefined) {
      fail({
        status: 401,
        code: "HM6001",
        message: `${EMBED_PATH} needs an Authorization: Bearer header with a server token`,
        headers: { "www-authenticate": "Bearer" },
      });
      return true;
    }
    const dir = view.current();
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
    const route = url.pathname
      .slice((embed ? EMBED_PATH : API_PATH).length)
      .split("/")
      .filter((p) => p !== "")
      .map((p) => decodeURIComponent(p));
    const params = url.searchParams;
    const key = JSON.stringify([
      route,
      [...params].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      [...bareParams(url.search)].sort(),
      view.build() ?? null,
      view.freshness() ?? null,
    ]);
    let cached = state.bodies.get(key);
    if (cached === undefined) {
      const answered = await answer(state, route, params, bareParams(url.search));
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

function payloadOf(resolved: PageState, id: string, look: BlockLook, view: ApiView) {
  const payload = blockPayload(resolved.data, id, look, {
    geographies: usedGeographies(resolved.data.blocks),
    ...(resolved.picks ? { picks: resolved.picks } : {}),
    ...(resolved.cleared ? { cleared: resolved.cleared } : {}),
  });
  const build = view.build();
  const freshness = view.freshness();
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
      heading: cardHeading(block, ctx),
      span: block.span,
      height: block.height ?? "default",
      idFromPosition: page.positional.includes(block.id),
    })),
  };
}
