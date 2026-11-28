export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DOCS_ORIGIN?: string;
}

const DOCS_PATH = /^\/(?:docs(?:\/|$)|_mintlify\/|mintlify-assets\/)/;

function isDocsPath(pathname: string): boolean {
  return DOCS_PATH.test(pathname);
}

async function proxyDocs(request: Request, origin: string): Promise<Response> {
  const url = new URL(request.url);
  const publicHost = url.host;
  const target = new URL(url.pathname + url.search, `https://${origin}`);
  const headers = new Headers(request.headers);
  headers.set("Host", origin);
  headers.set("X-Forwarded-Host", publicHost);
  headers.set("X-Forwarded-Proto", "https");
  const upstream = await fetch(new Request(target, request), { headers, redirect: "manual" });

  const location = upstream.headers.get("Location");
  if (location === null) return upstream;
  const redirect = new URL(location, target);
  if (redirect.host !== origin) return upstream;
  redirect.protocol = "https:";
  redirect.host = publicHost;
  const response = new Response(upstream.body, upstream);
  response.headers.set("Location", redirect.href);
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = env.DOCS_ORIGIN?.trim();
    if (origin && isDocsPath(new URL(request.url).pathname)) return proxyDocs(request, origin);
    return env.ASSETS.fetch(request);
  },
};
