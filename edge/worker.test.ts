import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./worker.ts";

const ORIGIN = "hatchmark.mintlify.site";

function env(docsOrigin: string): Env & { assets: Request[] } {
  const assets: Request[] = [];
  return {
    assets,
    DOCS_ORIGIN: docsOrigin,
    ASSETS: {
      async fetch(request) {
        assets.push(request);
        return new Response("asset", { status: 200 });
      },
    },
  };
}

function upstream(response: Response) {
  const calls: Request[] = [];
  vi.stubGlobal("fetch", async (input: Request, init?: RequestInit) => {
    calls.push(new Request(input, init));
    return response;
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("routing", () => {
  it.each([
    "/docs",
    "/docs/",
    "/docs/quickstart",
    "/docs/sitemap.xml",
    "/docs/llms.txt",
    "/_mintlify/api/search",
    "/mintlify-assets/_next/static/app.js",
  ])("proxies %s to the docs", async (path) => {
    const calls = upstream(new Response("docs"));
    const e = env(ORIGIN);
    await worker.fetch(new Request(`https://hatchmark.dev${path}`), e);
    expect(calls.map((call) => call.url)).toEqual([`https://${ORIGIN}${path}`]);
    expect(e.assets).toHaveLength(0);
  });

  it.each([
    "/",
    "/docsearch",
    "/docs..",
    "//docs",
    "/docs%2Fguide",
    "/waitlist/",
    "/_astro/index.css",
    "/_mintlify",
    "/sitemap.xml",
  ])("serves %s from the site", async (path) => {
    const calls = upstream(new Response("unexpected"));
    const e = env(ORIGIN);
    await worker.fetch(new Request(`https://hatchmark.dev${path}`), e);
    expect(calls).toHaveLength(0);
    expect(e.assets).toHaveLength(1);
  });
});

describe("worker", () => {
  it("proxies docs paths to the origin with the forwarded host", async () => {
    const calls = upstream(new Response("docs", { status: 200 }));
    const response = await worker.fetch(
      new Request("https://hatchmark.dev/docs/quickstart?x=1", {
        headers: { Accept: "text/html" },
      }),
      env(ORIGIN),
    );
    expect(await response.text()).toBe("docs");
    expect(calls).toHaveLength(1);
    const sent = calls[0] as Request;
    expect(sent.url).toBe(`https://${ORIGIN}/docs/quickstart?x=1`);
    expect(sent.headers.get("X-Forwarded-Host")).toBe("hatchmark.dev");
    expect(sent.headers.get("X-Forwarded-Proto")).toBe("https");
    expect(sent.headers.get("Accept")).toBe("text/html");
    expect(sent.redirect).toBe("manual");
  });

  it("forwards the method and body of API requests", async () => {
    const calls = upstream(Response.json({ results: [] }));
    await worker.fetch(
      new Request("https://hatchmark.dev/_mintlify/api/search", {
        method: "POST",
        body: JSON.stringify({ query: "metrics" }),
        headers: { "Content-Type": "application/json" },
      }),
      env(ORIGIN),
    );
    const sent = calls[0] as Request;
    expect(sent.method).toBe("POST");
    expect(await sent.json()).toEqual({ query: "metrics" });
  });

  it("rewrites redirects that point at the origin to the public host", async () => {
    upstream(
      new Response(null, {
        status: 308,
        headers: { Location: `https://${ORIGIN}/docs/quickstart` },
      }),
    );
    const response = await worker.fetch(
      new Request("https://hatchmark.dev/docs/start"),
      env(ORIGIN),
    );
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe("https://hatchmark.dev/docs/quickstart");
  });

  it("resolves relative redirects against the public host", async () => {
    upstream(new Response(null, { status: 301, headers: { Location: "/docs/" } }));
    const response = await worker.fetch(new Request("https://hatchmark.dev/docs"), env(ORIGIN));
    expect(response.headers.get("Location")).toBe("https://hatchmark.dev/docs/");
  });

  it("keeps redirects to other hosts", async () => {
    upstream(new Response(null, { status: 302, headers: { Location: "https://github.com/x" } }));
    const response = await worker.fetch(new Request("https://hatchmark.dev/docs/gh"), env(ORIGIN));
    expect(response.headers.get("Location")).toBe("https://github.com/x");
  });

  it("keeps credentials and client forwarding headers away from the origin", async () => {
    const calls = upstream(new Response("docs"));
    await worker.fetch(
      new Request("https://hatchmark.dev/docs/quickstart", {
        headers: {
          Cookie: "session=secret",
          Authorization: "Bearer secret",
          Forwarded: "for=203.0.113.9;host=evil.example",
          "X-Forwarded-For": "203.0.113.9",
          "X-Forwarded-Host": "evil.example",
          "Accept-Language": "en-US",
        },
      }),
      env(ORIGIN),
    );
    const sent = calls[0] as Request;
    expect(sent.headers.get("Cookie")).toBeNull();
    expect(sent.headers.get("Authorization")).toBeNull();
    expect(sent.headers.get("Forwarded")).toBeNull();
    expect(sent.headers.get("X-Forwarded-For")).toBeNull();
    expect(sent.headers.get("X-Forwarded-Host")).toBe("hatchmark.dev");
    expect(sent.headers.get("Host")).toBe(ORIGIN);
    expect(sent.headers.get("Accept-Language")).toBe("en-US");
  });

  it("drops cookies the origin sets, on pages and on redirects", async () => {
    for (const response of [
      new Response("docs", { headers: { "Set-Cookie": "a=1; Path=/" } }),
      new Response(null, {
        status: 302,
        headers: { Location: `https://${ORIGIN}/docs/`, "Set-Cookie": "a=1; Path=/" },
      }),
    ]) {
      upstream(response);
      const proxied = await worker.fetch(new Request("https://hatchmark.dev/docs"), env(ORIGIN));
      expect(proxied.headers.get("Set-Cookie")).toBeNull();
    }
  });

  it("passes an unparseable Location through unchanged", async () => {
    upstream(new Response(null, { status: 302, headers: { Location: "http://[" } }));
    const response = await worker.fetch(new Request("https://hatchmark.dev/docs/x"), env(ORIGIN));
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("http://[");
  });

  it("serves the site's assets for every other path", async () => {
    const calls = upstream(new Response("unexpected"));
    const e = env(ORIGIN);
    const response = await worker.fetch(new Request("https://hatchmark.dev/waitlist/"), e);
    expect(await response.text()).toBe("asset");
    expect(e.assets).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it.each(["/docs/", "/docs/quickstart", "/_mintlify/api/search", "/mintlify-assets/a.css"])(
    "answers 404 for %s while no origin is set, even when an asset matches",
    async (path) => {
      const calls = upstream(new Response("unexpected"));
      const e = env("");
      const response = await worker.fetch(new Request(`https://hatchmark.dev${path}`), e);
      expect(response.status).toBe(404);
      expect(e.assets).toHaveLength(0);
      expect(calls).toHaveLength(0);
    },
  );
});
