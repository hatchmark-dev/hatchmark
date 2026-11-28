import theme from "../../packages/hatchmark/src/render/themes/default.json" with { type: "json" };

type Mode = "light" | "dark";

const kebab = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function palette(mode: Mode, prefix: string): string[] {
  const colors = theme.color[mode];
  const data = theme.data[mode];
  return [
    ...Object.entries(colors).map(([name, value]) => `--color-${prefix}${kebab(name)}:${value}`),
    ...data.categorical.map((value, i) => `--color-${prefix}c${i + 1}:${value}`),
    ...data.categoricalFill.map((value, i) => `--color-${prefix}fill-c${i + 1}:${value}`),
    ...data.sequential.map((value, i) => `--color-${prefix}seq-${i + 1}:${value}`),
  ];
}

function variables(mode: Mode): string {
  const colors = theme.color[mode];
  return [
    ...palette(mode, ""),
    `--color-site:${mode === "light" ? colors.card : colors.page}`,
    `--color-frame:${mode === "light" ? colors.page : colors.cardAlt}`,
    `--color-added:color-mix(in srgb,${colors.good} 8%,transparent)`,
    `--color-removed:color-mix(in srgb,${colors.bad} 7%,transparent)`,
  ].join(";");
}

const font = `"${theme.font.sans.family}", ${theme.font.sans.fallback}`;

const constants = [
  `--font-sans:${font}`,
  `--font-display:${font}`,
  `--font-num:${font}`,
  '--font-mono:"IBM Plex Mono", ui-monospace, monospace',
  ...[theme.type.caption, theme.type.body, theme.type.title, theme.type.page, theme.type.kpi].map(
    ({ size }) => `--text-${size}:${size}px`,
  ),
  ...Object.entries(theme.radius).map(([name, value]) => `--radius-${name}:${value}px`),
  ...palette("dark", "dark-"),
].join(";");

export const TOKENS_CSS = [
  `:root{color-scheme:light dark;${constants};${variables("light")}}`,
  `@media (prefers-color-scheme:dark){:root{${variables("dark")}}}`,
].join("");
