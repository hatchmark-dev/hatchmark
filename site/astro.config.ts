import { defineConfig } from "astro/config";

export default defineConfig({
  base: process.env.SITE_BASE ?? "/",
  vite: {
    build: { assetsInlineLimit: 0 },
    server: { fs: { allow: [".."] } },
  },
});
