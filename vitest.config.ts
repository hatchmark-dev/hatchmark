import { defineConfig } from "vitest/config";
import { DurationSequencer } from "./scripts/test-shards.ts";

export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "scripts/**/*.test.ts",
      "bench/test/**/*.test.ts",
      "action/test/*.test.ts",
    ],
    globalSetup: ["packages/hatchmark/test/setup-runtime.ts"],
    sequence: { sequencer: DurationSequencer },
  },
});
