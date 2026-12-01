import path from "node:path";
import { buildPackage } from "../../elements/scripts/package.ts";

await buildPackage(
  path.join(import.meta.dirname, ".."),
  { index: "src/index.tsx", server: "src/server.ts" },
  ["index"],
);
