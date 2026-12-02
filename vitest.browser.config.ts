import { defineConfig } from "vitest/config";

/** Tests that drive headless Chromium and WebKit through Playwright (pnpm test:browser, CI job browser). */
export default defineConfig({
  resolve: { conditions: ["hatchmark-source", "module", "browser", "development|production"] },
  ssr: {
    resolve: { conditions: ["hatchmark-source", "module", "node", "development|production"] },
  },
  test: {
    include: ["packages/*/test/browser/**/*.browser.ts", "bench/test/**/*.browser.ts"],
    globalSetup: ["packages/hatchmark/test/setup-runtime.ts"],
    setupFiles: ["packages/hatchmark/test/setup-counties.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
