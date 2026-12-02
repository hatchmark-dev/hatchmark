import { defineConfig } from "vitest/config";

const DEV = "packages/hatchmark/test/browser/dev.browser.ts";

/** Tests that drive headless Chromium and WebKit through Playwright (pnpm test:browser, CI job browser). */
export default defineConfig({
  resolve: { conditions: ["hatchmark-source", "module", "browser", "development|production"] },
  ssr: {
    resolve: { conditions: ["hatchmark-source", "module", "node", "development|production"] },
  },
  test: {
    globalSetup: ["packages/hatchmark/test/setup-runtime.ts"],
    setupFiles: ["packages/hatchmark/test/setup-counties.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    projects: [
      {
        extends: true,
        test: { name: "dev", include: [DEV], sequence: { groupOrder: 0 } },
      },
      {
        extends: true,
        test: {
          name: "pages",
          include: ["packages/*/test/browser/**/*.browser.ts", "bench/test/**/*.browser.ts"],
          exclude: [DEV],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
