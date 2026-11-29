import { type ContactEnv, handleContact } from "./contact.ts";

export interface Env extends ContactEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DOCS_ORIGIN?: string;
  DOCS_DEPLOYMENT_HOST?: string;
}

interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

const DOCS_PATH = /^\/(?:docs(?:\/|$)|_mintlify\/|mintlify-assets\/)/;
const DROPPED_REQUEST_HEADERS = ["Cookie", "Authorization", "Forwarded", "X-Forwarded-For"];
const HOST_REWRITTEN_PATHS = new Set(["/docs/sitemap.xml", "/docs/robots.txt"]);
const PARTIAL_REQUEST_HEADERS = ["Range", "If-Range", "If-Modified-Since", "If-None-Match"];
const BODY_DERIVED_RESPONSE_HEADERS = [
  "Content-Length",
  "Content-Range",
  "Accept-Ranges",
  "ETag",
  "Last-Modified",
];

function isDocsPath(pathname: string): boolean {
  return DOCS_PATH.test(pathname);
}

function publicLocation(location: string | null, target: URL, publicHost: string): string | null {
  if (location === null || !URL.canParse(location, target.href)) return null;
  const redirect = new URL(location, target);
  if (redirect.host !== target.host) return null;
  redirect.protocol = "https:";
  redirect.host = publicHost;
  return redirect.href;
}

async function publicHostBody(
  response: Response,
  deploymentHost: string,
  publicHost: string,
): Promise<Response> {
  const body = (await response.text()).replaceAll(
    `https://${deploymentHost}/`,
    `https://${publicHost}/`,
  );
  const rewritten = new Response(body, response);
  for (const name of BODY_DERIVED_RESPONSE_HEADERS) rewritten.headers.delete(name);
  return rewritten;
}

async function proxyDocs(
  request: Request,
  origin: string,
  deploymentHost: string | undefined,
): Promise<Response> {
  const url = new URL(request.url);
  const publicHost = url.host;
  const target = new URL(url.pathname + url.search, `https://${origin}`);
  const headers = new Headers(request.headers);
  for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name);
  const rewritesHost = Boolean(deploymentHost) && HOST_REWRITTEN_PATHS.has(url.pathname);
  if (rewritesHost) for (const name of PARTIAL_REQUEST_HEADERS) headers.delete(name);
  headers.set("Host", origin);
  headers.set("X-Forwarded-Host", publicHost);
  headers.set("X-Forwarded-Proto", "https");
  const upstream = await fetch(new Request(target, request), { headers, redirect: "manual" });

  const response = new Response(upstream.body, upstream);
  response.headers.delete("Set-Cookie");
  const location = publicLocation(upstream.headers.get("Location"), target, publicHost);
  if (location !== null) response.headers.set("Location", location);
  if (rewritesHost && deploymentHost && upstream.status === 200) {
    return publicHostBody(response, deploymentHost, publicHost);
  }
  return response;
}

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/contact")
      return handleContact(request, env, (promise) => ctx.waitUntil(promise));
    if (!isDocsPath(pathname)) return env.ASSETS.fetch(request);
    const origin = env.DOCS_ORIGIN?.trim();
    if (!origin) return new Response("Not Found", { status: 404 });
    return proxyDocs(request, origin, env.DOCS_DEPLOYMENT_HOST?.trim());
  },
};
