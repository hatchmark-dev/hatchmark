import { defineConfig } from "vitest/config";
import { DurationSequencer } from "./scripts/test-shards.ts";

export default defineConfig({
  resolve: { conditions: ["hatchmark-source", "module", "browser", "development|production"] },
  ssr: {
    resolve: { conditions: ["hatchmark-source", "module", "node", "development|production"] },
  },
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "scripts/**/*.test.ts",
      "bench/test/**/*.test.ts",
      "action/test/*.test.ts",
    ],
    globalSetup: ["packages/hatchmark/test/setup-runtime.ts"],
    setupFiles: ["packages/hatchmark/test/setup-counties.ts"],
    sequence: { sequencer: DurationSequencer },
  },
});
