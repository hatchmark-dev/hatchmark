import path from "node:path";
import { buildPackage } from "./package.ts";

await buildPackage(
  path.join(import.meta.dirname, ".."),
  { index: "src/index.ts", "server.browser": "src/server-browser.ts", server: "src/server.ts" },
  ["index", "server.browser"],
);
