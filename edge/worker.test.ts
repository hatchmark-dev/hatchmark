import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./worker.ts";

const ORIGIN = "hatchmark.mintlify.site";

function env(docsOrigin: string): Env & { assets: Request[] } {
  const assets: Request[] = [];
  return {
    assets,
    DOCS_ORIGIN: docsOrigin,
    CONTACTS: {
      prepare() {
        throw new Error("unexpected database use");
      },
      batch() {
        throw new Error("unexpected database use");
      },
    },
    ASSETS: {
      async fetch(request) {
        assets.push(request);
        return new Response("asset", { status: 200 });
      },
    },
  };
}

const ctx = { waitUntil() {} };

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
    await worker.fetch(new Request(`https://hatchmark.dev${path}`), e, ctx);
    expect(calls.map((call) => call.url)).toEqual([`https://${ORIGIN}${path}`]);
    expect(e.assets).toHaveLength(0);
  });

  it.each([
    "/",
    "/docsearch",
    "/docs..",
    "//docs",
    "/docs%2Fguide",
    "/contact/",
    "/_astro/index.css",
    "/_mintlify",
    "/sitemap.xml",
  ])("serves %s from the site", async (path) => {
    const calls = upstream(new Response("unexpected"));
    const e = env(ORIGIN);
    await worker.fetch(new Request(`https://hatchmark.dev${path}`), e, ctx);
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
      ctx,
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
      ctx,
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
      ctx,
    );
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe("https://hatchmark.dev/docs/quickstart");
  });

  it("resolves relative redirects against the public host", async () => {
    upstream(new Response(null, { status: 301, headers: { Location: "/docs/" } }));
    const response = await worker.fetch(
      new Request("https://hatchmark.dev/docs"),
      env(ORIGIN),
      ctx,
    );
    expect(response.headers.get("Location")).toBe("https://hatchmark.dev/docs/");
  });

  it("keeps redirects to other hosts", async () => {
    upstream(new Response(null, { status: 302, headers: { Location: "https://github.com/x" } }));
    const response = await worker.fetch(
      new Request("https://hatchmark.dev/docs/gh"),
      env(ORIGIN),
      ctx,
    );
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
      ctx,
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
      const proxied = await worker.fetch(
        new Request("https://hatchmark.dev/docs"),
        env(ORIGIN),
        ctx,
      );
      expect(proxied.headers.get("Set-Cookie")).toBeNull();
    }
  });

  it("rewrites the deployment host to the public host in the docs sitemap", async () => {
    upstream(
      new Response(
        `<urlset><url><loc>https://hatchmark.mintlify.dev/docs/quickstart</loc></url><url><loc>https://hatchmark.mintlify.dev/docs/guides/build</loc></url></urlset>`,
        { headers: { "Content-Type": "text/xml", "Content-Length": "999", ETag: '"abc"' } },
      ),
    );
    const response = await worker.fetch(
      new Request("https://hatchmark.dev/docs/sitemap.xml"),
      {
        ...env(ORIGIN),
        DOCS_DEPLOYMENT_HOST: "hatchmark.mintlify.dev",
      },
      ctx,
    );
    expect(await response.text()).toBe(
      `<urlset><url><loc>https://hatchmark.dev/docs/quickstart</loc></url><url><loc>https://hatchmark.dev/docs/guides/build</loc></url></urlset>`,
    );
    expect(response.headers.get("Content-Type")).toBe("text/xml");
    expect(response.headers.get("Content-Length")).toBeNull();
    expect(response.headers.get("ETag")).toBeNull();
  });

  it("asks the origin for the whole sitemap and drops validators it cannot keep", async () => {
    const calls = upstream(
      new Response("<loc>https://hatchmark.mintlify.dev/docs/a</loc>", {
        headers: {
          "Accept-Ranges": "bytes",
          "Last-Modified": "Sun, 29 Nov 2026 03:32:16 GMT",
          ETag: '"abc"',
        },
      }),
    );
    const response = await worker.fetch(
      new Request("https://hatchmark.dev/docs/robots.txt", {
        headers: {
          Range: "bytes=0-1023",
          "If-Range": '"abc"',
          "If-Modified-Since": "Sun, 29 Nov 2026 03:32:16 GMT",
          "If-None-Match": '"abc"',
        },
      }),
      { ...env(ORIGIN), DOCS_DEPLOYMENT_HOST: "hatchmark.mintlify.dev" },
      ctx,
    );
    const sent = calls[0] as Request;
    for (const name of ["Range", "If-Range", "If-Modified-Since", "If-None-Match"]) {
      expect(sent.headers.get(name)).toBeNull();
    }
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<loc>https://hatchmark.dev/docs/a</loc>");
    for (const name of ["Accept-Ranges", "Last-Modified", "ETag", "Content-Range"]) {
      expect(response.headers.get(name)).toBeNull();
    }
  });

  it("keeps range and conditional requests for other docs paths", async () => {
    const calls = upstream(new Response("docs"));
    await worker.fetch(
      new Request("https://hatchmark.dev/docs/quickstart", {
        headers: { Range: "bytes=0-10", "If-None-Match": '"abc"' },
      }),
      { ...env(ORIGIN), DOCS_DEPLOYMENT_HOST: "hatchmark.mintlify.dev" },
      ctx,
    );
    const sent = calls[0] as Request;
    expect(sent.headers.get("Range")).toBe("bytes=0-10");
    expect(sent.headers.get("If-None-Match")).toBe('"abc"');
  });

  it("rewrites only the Sitemap URL in the docs robots.txt", async () => {
    upstream(
      new Response(
        "User-agent: *\nDisallow: /_next/\nSitemap: https://hatchmark.mintlify.dev/docs/sitemap.xml\n",
      ),
    );
    const response = await worker.fetch(
      new Request("https://hatchmark.dev/docs/robots.txt"),
      {
        ...env(ORIGIN),
        DOCS_DEPLOYMENT_HOST: "hatchmark.mintlify.dev",
      },
      ctx,
    );
    expect(await response.text()).toBe(
      "User-agent: *\nDisallow: /_next/\nSitemap: https://hatchmark.dev/docs/sitemap.xml\n",
    );
  });

  it.each([
    ["/docs/quickstart", 200],
    ["/docs/sitemap.xml", 304],
  ])("leaves the body of %s with status %i untouched", async (path, status) => {
    const page = `<meta property="og:image" content="https://hatchmark.mintlify.dev/docs/og">`;
    upstream(new Response(status === 304 ? null : page, { status }));
    const response = await worker.fetch(
      new Request(`https://hatchmark.dev${path}`),
      {
        ...env(ORIGIN),
        DOCS_DEPLOYMENT_HOST: "hatchmark.mintlify.dev",
      },
      ctx,
    );
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(status === 304 ? "" : page);
  });

  it("rewrites only the exact deployment host prefix", async () => {
    upstream(
      new Response(
        "<loc>https://hatchmark.mintlify.dev.evil.example/x</loc><loc>http://hatchmark.mintlify.dev/docs/a</loc><loc>https://hatchmark.mintlify.site/docs/b</loc>",
      ),
    );
    const response = await worker.fetch(
      new Request("https://hatchmark.dev/docs/sitemap.xml"),
      {
        ...env(ORIGIN),
        DOCS_DEPLOYMENT_HOST: "hatchmark.mintlify.dev",
      },
      ctx,
    );
    expect(await response.text()).toBe(
      "<loc>https://hatchmark.mintlify.dev.evil.example/x</loc><loc>http://hatchmark.mintlify.dev/docs/a</loc><loc>https://hatchmark.mintlify.site/docs/b</loc>",
    );
  });

  it("passes an unparseable Location through unchanged", async () => {
    upstream(new Response(null, { status: 302, headers: { Location: "http://[" } }));
    const response = await worker.fetch(
      new Request("https://hatchmark.dev/docs/x"),
      env(ORIGIN),
      ctx,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("http://[");
  });

  it("serves the site's assets for every other path", async () => {
    const calls = upstream(new Response("unexpected"));
    const e = env(ORIGIN);
    const response = await worker.fetch(new Request("https://hatchmark.dev/contact/"), e, ctx);
    expect(await response.text()).toBe("asset");
    expect(e.assets).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it.each(["/docs/", "/docs/quickstart", "/_mintlify/api/search", "/mintlify-assets/a.css"])(
    "answers 404 for %s while no origin is set, even when an asset matches",
    async (path) => {
      const calls = upstream(new Response("unexpected"));
      const e = env("");
      const response = await worker.fetch(new Request(`https://hatchmark.dev${path}`), e, ctx);
      expect(response.status).toBe(404);
      expect(e.assets).toHaveLength(0);
      expect(calls).toHaveLength(0);
    },
  );
});
