import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { TOKENS_CSS } from "./src/tokens.ts";

const PREVIEW_RESIZE = `addEventListener("message",(e)=>{const h=e.data?.height;if(typeof h!=="number")return;for(const f of document.querySelectorAll("iframe.hm-preview"))if(f.contentWindow===e.source)f.style.height=\`\${Math.ceil(h)}px\`})`;

export default defineConfig({
  base: process.env.SITE_BASE ?? "/",
  integrations: [
    starlight({
      title: "Hatchmark",
      description: "Open-source BI for people and agents.",
      disable404Route: true,
      logo: {
        light: "../assets/brand/hatchmark-wordmark-light.svg",
        dark: "../assets/brand/hatchmark-wordmark-dark.svg",
        replacesTitle: true,
      },
      favicon: "/favicon.svg",
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/superheavy-dev/hatchmark" },
      ],
      customCss: [
        "@fontsource/ibm-plex-mono/400.css",
        "./src/styles/fonts.css",
        "./src/styles/docs.css",
      ],
      components: {
        ThemeSelect: "./src/components/Empty.astro",
      },
      head: [
        { tag: "style", content: TOKENS_CSS },
        { tag: "script", content: PREVIEW_RESIZE },
      ],
      sidebar: [
        { label: "Quickstart", slug: "docs/quickstart" },
        { label: "Overview", slug: "docs" },
        {
          label: "Project files",
          items: [
            { label: "Project (hatchmark.yaml)", slug: "docs/project" },
            { label: "Metrics", slug: "docs/metrics" },
            { label: "Dashboards", slug: "docs/dashboards" },
          ],
        },
        {
          label: "Components",
          items: [
            { label: "KPI", slug: "docs/components/kpi" },
            { label: "Line and area", slug: "docs/components/line" },
            { label: "Bar", slug: "docs/components/bar" },
            { label: "Stacked", slug: "docs/components/stacked" },
            { label: "Series groups", slug: "docs/components/groups" },
            { label: "Pie and donut", slug: "docs/components/pie" },
            { label: "Scatter", slug: "docs/components/scatter" },
            { label: "Table", slug: "docs/components/table" },
            { label: "Map", slug: "docs/components/map" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "Command line", slug: "docs/cli" },
            { label: "Build", slug: "docs/build" },
            { label: "Diagnostics", slug: "docs/diagnostics" },
            { label: "Numbers", slug: "docs/numbers" },
            { label: "Geography", slug: "docs/geo" },
            { label: "Theme", slug: "docs/theme" },
          ],
        },
      ],
    }),
  ],
  vite: {
    server: { fs: { allow: [".."] } },
  },
});
