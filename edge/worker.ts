export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DOCS_ORIGIN?: string;
}

const DOCS_PATH = /^\/(?:docs(?:\/|$)|_mintlify\/|mintlify-assets\/)/;
const DROPPED_REQUEST_HEADERS = ["Cookie", "Authorization", "Forwarded", "X-Forwarded-For"];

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

async function proxyDocs(request: Request, origin: string): Promise<Response> {
  const url = new URL(request.url);
  const publicHost = url.host;
  const target = new URL(url.pathname + url.search, `https://${origin}`);
  const headers = new Headers(request.headers);
  for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name);
  headers.set("Host", origin);
  headers.set("X-Forwarded-Host", publicHost);
  headers.set("X-Forwarded-Proto", "https");
  const upstream = await fetch(new Request(target, request), { headers, redirect: "manual" });

  const response = new Response(upstream.body, upstream);
  response.headers.delete("Set-Cookie");
  const location = publicLocation(upstream.headers.get("Location"), target, publicHost);
  if (location !== null) response.headers.set("Location", location);
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!isDocsPath(new URL(request.url).pathname)) return env.ASSETS.fetch(request);
    const origin = env.DOCS_ORIGIN?.trim();
    if (!origin) return new Response("Not Found", { status: 404 });
    return proxyDocs(request, origin);
  },
};
