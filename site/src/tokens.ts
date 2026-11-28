import theme from "../../packages/hatchmark/src/render/themes/default.json" with { type: "json" };

type Mode = "light" | "dark";

const kebab = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function variables(mode: Mode): string {
  const colors = theme.color[mode];
  return [
    ...Object.entries(colors).map(([name, value]) => `--color-${kebab(name)}:${value}`),
    `--color-site:${mode === "light" ? colors.card : colors.page}`,
    `--color-fill-c1:${theme.data[mode].categoricalFill[0]}`,
    `--color-added:color-mix(in srgb,${colors.good} 9%,transparent)`,
    `--color-removed:color-mix(in srgb,${colors.bad} 8%,transparent)`,
  ].join(";");
}

const font = `"${theme.font.sans.family}", ${theme.font.sans.fallback}`;

export const TOKENS_CSS = [
  `:root{color-scheme:light dark;--font-sans:${font};--font-mono:"IBM Plex Mono", ui-monospace, monospace;--radius-card:${theme.radius.card}px;--radius-control:${theme.radius.control}px;${variables("light")}}`,
  `@media (prefers-color-scheme:dark){:root{${variables("dark")}}}`,
].join("");
