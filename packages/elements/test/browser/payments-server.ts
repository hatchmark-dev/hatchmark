import { createServer, type Server } from "node:http";
import { createApi } from "../../../hatchmark/src/serve/api.js";
import { createHandler } from "../../../hatchmark/src/serve/http.js";
import { serveBuild } from "../../../hatchmark/test/serve/built.js";
import {
  paymentsProject,
  removePaymentsProjects,
} from "../../../hatchmark/test/serve/payments-fixture.js";

export const SCRIPT = '<script type="module" src="/_hatchmark/static/elements.js"></script>';

/** An HTML page that loads the served script after the given body. */
export const page = (body: string, head = ""): string =>
  `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">${head}</head><body style="margin:0;padding:16px">${body}${SCRIPT}</body></html>`;

export interface Payments {
  origin: string;
  root: string;
  /** Every API request, as path and query, in the order serve got them. */
  requests: string[];
  /** Pages served by path. */
  pages: Map<string, string>;
  /** A block's payload from serve, for a query string. */
  block(
    name: string,
    query?: string,
  ): Promise<{ state: Record<string, unknown>; block: Record<string, unknown> }>;
  close(): Promise<void>;
}

/** Serves the payments project as hatchmark serve does, with its API, its files and test pages. */
export async function servePayments(options: { loneDay?: boolean } = {}): Promise<Payments> {
  const root = await paymentsProject(options);
  const out = await serveBuild(root);
  const view = {
    current: () => out,
    assets: () => out,
    status: () => ({}),
    publicStatus: () => ({}),
    build: () => "build-1",
    freshness: () => ({ updatedAt: "2026-11-30T12:00:00.000Z", late: false }),
  };
  const api = createApi(view, { tokens: [], allowedOrigins: [] });
  const files = createHandler(view);
  const requests: string[] = [];
  const pages = new Map<string, string>();
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const html = pages.get(url.pathname);
    if (html !== undefined) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
      return;
    }
    if (url.pathname.startsWith("/api/") && req.headers["x-oracle"] === undefined)
      requests.push(url.pathname + url.search);
    if (!(await api(req, res, url))) await files(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return {
    origin,
    root,
    requests,
    pages,
    block: async (name, query = "") => {
      const [dashboard, id] = name.split(".");
      const response = await fetch(
        `${origin}/api/v1/dashboards/${dashboard}/blocks/${id}${query ? `?${query}` : ""}`,
        { headers: { "x-oracle": "1" } },
      );
      if (!response.ok) throw new Error(`${name}?${query}: ${response.status}`);
      return response.json();
    },
    close: async () => {
      await new Promise((r) => server.close(r));
      await removePaymentsProjects();
    },
  };
}
