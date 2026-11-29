# edge

The Cloudflare Worker that serves https://hatchmark.dev. `.github/workflows/site-deploy.yml` deploys it on every push to main.

- Every path is a static asset from the landing page build (`site/dist`), with the headers in `_headers`. A path with no asset answers 404.
- `/docs`, `/docs/*`, `/_mintlify/*` and `/mintlify-assets/*` run `worker.ts`, which proxies them to the Mintlify deployment named by `DOCS_ORIGIN` (a bare host such as `hatchmark.mintlify.site`), following [Mintlify's Cloudflare subpath guide](https://www.mintlify.com/docs/deploy/cloudflare). Redirects that point at the origin are rewritten to the public host. Mintlify writes its own deployment host (`DOCS_DEPLOYMENT_HOST`, such as `hatchmark.mintlify.dev`) into `/docs/sitemap.xml` and the Sitemap line of `/docs/robots.txt`, so the Worker rewrites `https://<DOCS_DEPLOYMENT_HOST>/` to the public host in those two responses. While `DOCS_ORIGIN` is empty, these paths answer 404 too.
- `POST /api/contact` runs `contact.ts`, which takes the "Talk to us" form from `/contact/` as JSON (name, work email, company, team size, optional note). It validates the fields with the same rules the form uses, drops submissions that fill the hidden `website` field, allows each IP address 5 contacts an hour, and stores the contact in the `hatchmark-contacts` D1 database. The rate limit keeps an unkeyed SHA-256 hash of the IP address with the attempt time. That hash is pseudonymous, not anonymous; rows older than an hour are deleted by the next valid submission. The `contacts` table holds no IP address.
- When the `CONTACT_WEBHOOK_URL` secret is set, each new contact is also posted there as a Slack incoming-webhook message whose fields are `plain_text` blocks, so names and notes cannot mention, link or format. Redirects are refused and the request times out after 5 seconds; failures are logged with the status only. While it is unset, contacts are only stored.
- `wrangler.jsonc` is the source of truth for the Worker's settings and variables: a deploy replaces anything changed in the dashboard.

The hostnames are zone settings, not part of the deploy: `hatchmark.dev` is a Workers custom domain of `hatchmark-site`, and `www.hatchmark.dev` is a proxied DNS record that a redirect rule sends to the apex with a 301, keeping the path and query.

## Turning on the docs

1. In the Mintlify dashboard, set the custom domain to `hatchmark.dev/docs`.
2. Set `DOCS_ORIGIN` in `wrangler.jsonc` to the project's `<subdomain>.mintlify.site` host and merge.

## Contacts

The schema lives in `migrations/`. Apply a new migration before merging the code that needs it:

```sh
npx wrangler d1 migrations apply hatchmark-contacts --remote --config edge/wrangler.jsonc
```

Read the latest contacts:

```sh
npx wrangler d1 execute hatchmark-contacts --remote --config edge/wrangler.jsonc \
  --command "SELECT created_at, name, email, company, team_size, note FROM contacts ORDER BY id DESC LIMIT 20"
```

Set or clear the notification target:

```sh
npx wrangler secret put CONTACT_WEBHOOK_URL --config edge/wrangler.jsonc
npx wrangler secret delete CONTACT_WEBHOOK_URL --config edge/wrangler.jsonc
```

## Local check

```sh
pnpm vitest run edge
```
