# Embedding Hatchmark blocks

These three apps show blocks from the [Meridian Pay](../meridian-pay) global payments dashboard inside your own pages. Each one reads the blocks from `hatchmark serve`'s API, so start that first:

```sh
cd examples/meridian-pay
HATCHMARK_ALLOWED_ORIGINS=http://localhost:5173,http://localhost:3000,http://localhost:8090 npx hatchmark serve --port 4000
```

`HATCHMARK_ALLOWED_ORIGINS` lets pages on those addresses read the API from the browser. A page served by the same origin as `hatchmark serve` needs no setting.

| Example                      | Run                                                  | Open                  |
| ---------------------------- | ---------------------------------------------------- | --------------------- |
| [Plain HTML](html)           | `python3 -m http.server 8090 -d examples/embed/html` | http://localhost:8090 |
| [Vite and React](vite-react) | `npm install && npm run dev` in its folder           | http://localhost:5173 |
| [Next.js](nextjs)            | `npm install && npm run dev` in its folder           | http://localhost:3000 |

In every example, clicking a country in the bar list or on the map, or a region in the bar chart, filters the other blocks, as it does on the dashboard page.
