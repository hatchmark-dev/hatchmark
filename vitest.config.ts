import { defineConfig } from "vitest/config";
import { DurationSequencer } from "./scripts/test-shards.ts";

export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "scripts/**/*.test.ts",
      "edge/**/*.test.ts",
      "site/src/**/*.test.ts",
      "bench/test/**/*.test.ts",
    ],
    globalSetup: ["packages/hatchmark/test/setup-runtime.ts"],
    sequence: { sequencer: DurationSequencer },
  },
});
