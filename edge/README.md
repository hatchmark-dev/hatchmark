# edge

The Cloudflare Worker that serves https://hatchmark.dev. `.github/workflows/site-deploy.yml` deploys it on every push to main.

- Every path is a static asset from the landing page build (`site/dist`), with the headers in `_headers`. A path with no asset answers 404.
- `/docs`, `/docs/*`, `/_mintlify/*` and `/mintlify-assets/*` run `worker.ts`, which proxies them to the Mintlify deployment named by `DOCS_ORIGIN` (a bare host such as `hatchmark.mintlify.site`), following [Mintlify's Cloudflare subpath guide](https://www.mintlify.com/docs/deploy/cloudflare). Redirects that point at the origin are rewritten to the public host. Mintlify writes its own deployment host (`DOCS_DEPLOYMENT_HOST`, such as `hatchmark.mintlify.dev`) into `/docs/sitemap.xml` and the Sitemap line of `/docs/robots.txt`, so the Worker rewrites `https://<DOCS_DEPLOYMENT_HOST>/` to the public host in those two responses. While `DOCS_ORIGIN` is empty, these paths answer 404 too.
- `POST /api/contact`, which the "Talk to us" form on `/contact/` sends to, is handled by a separate Worker that owns the zone route `hatchmark.dev/api/contact`. Cloudflare runs a zone route ahead of this Worker's custom domain, so the request never reaches this Worker.
- `wrangler.jsonc` is the source of truth for the Worker's settings and variables: a deploy replaces anything changed in the dashboard.

The hostnames are zone settings, not part of the deploy: `hatchmark.dev` is a Workers custom domain of `hatchmark-site`, and `www.hatchmark.dev` is a proxied DNS record that a redirect rule sends to the apex with a 301, keeping the path and query.

## Turning on the docs

1. In the Mintlify dashboard, set the custom domain to `hatchmark.dev/docs`.
2. Set `DOCS_ORIGIN` in `wrangler.jsonc` to the project's `<subdomain>.mintlify.site` host and merge.

## Local check

```sh
pnpm vitest run edge
```
