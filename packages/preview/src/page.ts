import { DEFAULT_THEME } from "../../hatchmark/src/render/theme.js";
import { PALETTE_ALIASES, PALETTE_NAMES } from "../../hatchmark/src/spec/config.js";
import type { GalleryEntry } from "./entries.js";

export interface BuildInfo {
  pr?: number;
  sha?: string;
}

export interface Example {
  slug: string;
  company: string;
  title: string;
  description: string;
  path: string;
}

export interface SiteInput {
  entries: readonly GalleryEntry[];
  /** Example projects built under examples/<slug>/, listed on the examples page. */
  examples?: readonly Example[];
  head: string;
  build: BuildInfo;
  /** The gallery in other themes, each written under <name>/components/. */
  themes?: readonly {
    name: string;
    label: string;
    entries: readonly GalleryEntry[];
    head: string;
  }[];
}

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const PAGES: readonly (readonly [id: string, label: string, path: string])[] = [
  ["dashboard", "Example dashboard", "dashboard/sales/"],
  ["period", "Date range picker", "dashboard/explorer/"],
  ["periods", "Picker variants", "periods/"],
  ["segments", "Segment filter", "segments/"],
  ["selects", "Select filter", "selects/"],
  ["titles", "Numbers in titles", "titles/live/"],
  ["crossfilter", "Pick a category", "crossfilter/picks/"],
  ["pages", "Linked pages", "pages/overview/"],
  ["nav", "Navigation", "nav/"],
  ["layout-rail", "KPI rail", "layouts/payments/"],
  ["layout-hero", "Headline card", "layouts/saas/"],
  ["layout-groups", "Group variants", "layouts/variants/"],
  ["funnel-store", "Store funnel", "funnels/store/"],
  ["funnel-pipeline", "Pipeline funnel", "funnels/pipeline/"],
  ["freshness-stale", "Stale data banner", "freshness-stale/sales/"],
  ["freshness-failed", "Failed refresh banner", "freshness-failed/sales/"],
  ["freshness-newer", "Newer data banner", "freshness-newer/sales/"],
];

const STYLE = `:root {
  --bg: #ffffff;
  --fg: #141414;
  --muted: #6b6b6b;
  --line: #e4e4e4;
  --surface: #f7f7f7;
  --hover: #efefef;
  --accent: #1769c9;
  color-scheme: light;
  font-family: "IBM Plex Sans", system-ui, sans-serif;
  font-size: 14px;
  line-height: 1.5;
}
[data-theme="dark"] {
  --bg: #111111;
  --fg: #ececec;
  --muted: #9b9b9b;
  --line: #2b2b2b;
  --surface: #181818;
  --hover: #222222;
  --accent: #6aa9f5;
  color-scheme: dark;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); }
a { color: inherit; }
code { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 12px; color: var(--muted); }
.icon { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; flex: none; }`;

const ICONS = {
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  desktop: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18h2"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
};

function icon(name: keyof typeof ICONS): string {
  return `<svg class="icon ${name}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function buildLabel(build: BuildInfo): string {
  const source = build.pr !== undefined ? `PR #${build.pr}` : build.sha ? "main" : "local build";
  return build.sha ? `${source} · ${build.sha.slice(0, 7)}` : source;
}

function examplePages(
  examples: readonly Example[],
): (readonly [id: string, label: string, path: string])[] {
  if (examples.length === 0) return [];
  return [
    ["examples", "All examples", "examples/"],
    ...examples.map(
      (example) => [`example-${example.slug}`, example.company, example.path] as const,
    ),
  ];
}

function groupByComponent(
  entries: readonly GalleryEntry[],
  examples: readonly Example[] = [],
): Map<string, GalleryEntry[]> {
  const groups = new Map<string, GalleryEntry[]>();
  const seen = new Set<string>();
  const pages = new Set([...PAGES, ...examplePages(examples)].map(([id]) => id));
  for (const { slug } of examples) {
    if (!ID.test(slug))
      throw new Error(`example slug "${slug}" must be lowercase letters, digits and dashes`);
  }
  for (const entry of entries) {
    for (const id of [entry.component, entry.variant]) {
      if (!ID.test(id))
        throw new Error(`gallery id "${id}" must be lowercase letters, digits and dashes`);
    }
    if (pages.has(entry.component))
      throw new Error(`gallery component "${entry.component}" has the name of a preview page`);
    const key = `${entry.component}--${entry.variant}`;
    if (seen.has(key))
      throw new Error(`gallery entry ${entry.component}/${entry.variant} is registered twice`);
    seen.add(key);
    const group = groups.get(entry.component);
    if (group) group.push(entry);
    else groups.set(entry.component, [entry]);
  }
  return groups;
}

const FAVICONS = `<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="/favicon-16.png" type="image/png" sizes="16x16">
<link rel="icon" href="/favicon-32.png" type="image/png" sizes="32x32">
<link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon-180.png">`;

function htmlDocument(title: string, style: string, body: string, head = ""): string {
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
${FAVICONS}
<style>
${STYLE}
${style}
</style>${head ? `\n${head}` : ""}
</head>
<body>
${body}
</body>
</html>
`;
}

const SHELL_STYLE = `html, body { height: 100%; }
body { display: grid; grid-template: "bar bar" 44px "nav main" minmax(0, 1fr) / 256px minmax(0, 1fr); font-size: 13px; }
header { grid-area: bar; display: flex; align-items: center; gap: 8px; padding: 0 10px 0 14px; border-bottom: 1px solid var(--line); min-width: 0; }
.brand { display: flex; align-items: center; gap: 8px; font-weight: 600; white-space: nowrap; }
.brand img { display: block; height: 20px; width: auto; }
[data-theme="dark"] .brand .light, :root:not([data-theme="dark"]) .brand .dark { display: none; }
.info { color: var(--muted); white-space: nowrap; }
.divider { width: 1px; height: 20px; background: var(--line); flex: none; }
#crumb { flex: 1; min-width: 0; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#crumb b { color: var(--fg); font-weight: 500; }
button { font: inherit; color: var(--muted); background: none; border: 0; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; min-width: 30px; padding: 0 7px; flex: none; }
button:hover { color: var(--fg); background: var(--hover); }
#theme .moon, [data-theme="dark"] #theme .sun { display: none; }
[data-theme="dark"] #theme .moon { display: block; }
[role="group"] { display: inline-flex; gap: 1px; padding: 1px; border: 1px solid var(--line); border-radius: 7px; flex: none; }
[role="group"] button { height: 26px; min-width: 28px; border-radius: 5px; }
[role="group"] button[aria-pressed="true"] { color: var(--fg); background: var(--surface); box-shadow: inset 0 0 0 1px var(--line); }
#copy { color: var(--fg); border: 1px solid var(--line); height: 28px; padding: 0 10px; }
#copy[data-copied] span { display: none; }
#copy[data-copied]::after { content: "Copied"; }
select { font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; height: 28px; padding: 0 4px; }
#menu { display: none; }
nav { grid-area: nav; overflow-y: auto; padding: 10px 8px 24px; border-right: 1px solid var(--line); background: var(--bg); }
#search { width: 100%; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; height: 30px; padding: 0 8px; }
nav h2 { color: var(--muted); font-size: 11px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.04em; margin: 14px 8px 4px; }
nav ul { list-style: none; margin: 0; padding: 0; }
nav a { display: block; padding: 4px 8px; border-radius: 6px; text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
nav a:hover { background: var(--hover); }
nav a[aria-current="page"] { color: var(--accent); background: var(--surface); }
summary { display: flex; align-items: center; cursor: pointer; list-style: none; border-radius: 6px; }
summary::-webkit-details-marker { display: none; }
summary::before { content: "▸"; width: 16px; color: var(--muted); font-size: 10px; text-align: center; flex: none; }
details[open] > summary::before { content: "▾"; }
summary a { flex: 1; padding-left: 2px; }
summary code { padding: 0 8px; }
details ul a { padding-left: 26px; color: var(--muted); }
#none { color: var(--muted); margin: 12px 8px; }
main { grid-area: main; display: flex; background: var(--surface); min-width: 0; min-height: 0; overflow-x: auto; }
iframe { width: 100%; height: 100%; border: 0; margin-inline: auto; background: var(--bg); }
body[data-width="mobile"] iframe { box-sizing: content-box; flex: none; width: 390px; border-inline: 1px solid var(--line); }
@media (max-width: 640px) {
  body { grid-template: "bar" 44px "main" minmax(0, 1fr) / minmax(0, 1fr); }
  header { gap: 2px; padding: 0 6px; }
  #menu { display: inline-flex; }
  .brand span, .info, .divider, [role="group"], #copy span { display: none; }
  #copy { border: 0; padding: 0 7px; }
  nav { grid-area: main; z-index: 1; display: none; border-right: 0; padding: 12px; }
  body[data-drawer="open"] nav { display: block; }
  body[data-width="mobile"] iframe { width: 100%; border: 0; }
  nav a { padding: 8px; font-size: 14px; }
  details ul a { padding-left: 26px; }
}`;

/** Palettes the example dashboard is also built in, each with a sample brand logo. */
export const PREVIEW_PALETTES: readonly string[] = PALETTE_NAMES;

const SHELL_SCRIPT = `const frame = document.getElementById("frame");
const nav = document.getElementById("nav");
const search = document.getElementById("search");
const crumb = document.getElementById("crumb");
const themeButton = document.getElementById("theme");
const copyButton = document.getElementById("copy");
const menuButton = document.getElementById("menu");
const localeSelect = document.getElementById("locale");
const paletteSelect = document.getElementById("palette");
const lookSelect = document.getElementById("look");
const LOCALES = ["en-US", "de-DE", "ja-JP"];
const PALETTES = ${JSON.stringify(PREVIEW_PALETTES)};
const PALETTE_ALIASES = ${JSON.stringify(PALETTE_ALIASES)};
const systemTheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
const state = { route: "", theme: systemTheme, width: "desktop", locale: "en-US", palette: "", look: "" };
let openComponent = "";
let userScrolled = false;
function link(route) {
  return nav.querySelector('a[data-route="' + CSS.escape(route) + '"]');
}
function isPage(route) {
  return Object.hasOwn(PAGES, route);
}
function routeOf(id) {
  const route = id.replace("--", "/");
  return link(route) ? route : "";
}
function anchorOf(route) {
  return route.replace("/", "--");
}
function componentPage(component) {
  const base = state.look ? state.look + "/components/" : "components/";
  return component ? base + component + "/" : base;
}
function localize(path, locale, palette, look) {
  if (!path.startsWith("dashboard/")) return path;
  if (look) return "dashboard-theme-" + look + path.slice("dashboard".length);
  if (palette) return "dashboard-palette-" + palette + path.slice("dashboard".length);
  return locale !== "en-US" ? "dashboard-" + locale + path.slice("dashboard".length) : path;
}
function read() {
  const hash = location.hash.startsWith("#/") ? location.hash.slice(2) : "";
  const cut = hash.indexOf("?");
  let route = cut < 0 ? hash : hash.slice(0, cut);
  while (route.endsWith("/")) route = route.slice(0, -1);
  const params = new URLSearchParams(cut < 0 ? "" : hash.slice(cut + 1));
  state.route = link(route) ? route : "";
  const theme = params.get("theme");
  state.theme = theme === "dark" || theme === "light" ? theme : systemTheme;
  state.width = params.get("width") === "mobile" ? "mobile" : "desktop";
  const locale = params.get("locale");
  state.locale = LOCALES.includes(locale) ? locale : "en-US";
  const asked = params.get("palette");
  const palette = Object.hasOwn(PALETTE_ALIASES, asked) ? PALETTE_ALIASES[asked] : asked;
  state.palette = PALETTES.includes(palette) ? palette : "";
  if (state.palette) state.locale = "en-US";
  const look = params.get("look");
  state.look = LOOKS.includes(look) ? look : "";
  if (state.look) {
    state.locale = "en-US";
    state.palette = "";
  }
}
function params() {
  const params = new URLSearchParams({ theme: state.theme, width: state.width });
  if (state.locale !== "en-US") params.set("locale", state.locale);
  if (state.palette) params.set("palette", state.palette);
  if (state.look) params.set("look", state.look);
  return "?" + params;
}
function frameSrc() {
  if (isPage(state.route)) return localize(PAGES[state.route], state.locale, state.palette, state.look) + location.search;
  const page = componentPage(state.route.split("/")[0]) + location.search;
  return state.route.includes("/") ? page + "#" + anchorOf(state.route) : page;
}
function shown() {
  const page = frame.contentWindow?.location;
  return page && page.href !== "about:blank"
    ? page.pathname.slice(1) + page.search + page.hash
    : frame.getAttribute("src");
}
function paintCrumb() {
  crumb.textContent = "";
  const current = link(state.route);
  const bold = document.createElement("b");
  if (!current) {
    crumb.textContent = "All components";
  } else if (isPage(state.route) || !state.route.includes("/")) {
    bold.textContent = current.textContent;
    crumb.append(bold);
  } else {
    bold.textContent = current.textContent;
    crumb.append(state.route.split("/")[0] + " › ", bold);
  }
}
function paintNav() {
  const tail = params();
  for (const a of nav.querySelectorAll("a[data-route]")) {
    a.href = "#/" + a.dataset.route + tail;
    if (a.dataset.route === state.route) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const component = isPage(state.route) ? "" : state.route.split("/")[0];
  if (component !== openComponent) {
    for (const details of search.value ? [] : nav.querySelectorAll("details")) {
      if (details.dataset.component === openComponent) details.open = false;
      if (details.dataset.component === component) details.open = true;
    }
    openComponent = component;
  }
  link(state.route)?.scrollIntoView({ block: "nearest" });
}
function paint() {
  document.documentElement.dataset.theme = state.theme;
  document.body.dataset.width = state.width;
  const inner = frame.contentDocument?.documentElement;
  if (inner) {
    inner.dataset.theme = state.theme;
    inner.dataset.width = state.width;
  }
  themeButton.setAttribute("aria-pressed", String(state.theme === "dark"));
  for (const button of document.querySelectorAll("button[data-width]")) {
    button.setAttribute("aria-pressed", String(button.dataset.width === state.width));
  }
  localeSelect.value = state.locale;
  localeSelect.hidden = !(isPage(state.route) && PAGES[state.route].startsWith("dashboard/"));
  paletteSelect.value = state.palette;
  paletteSelect.hidden = localeSelect.hidden;
  lookSelect.value = state.look;
  lookSelect.hidden = LOOKS.length === 0 || (isPage(state.route) && localeSelect.hidden);
  paintCrumb();
  paintNav();
  history.replaceState(null, "", "#/" + state.route + params());
}
function apply() {
  const src = frameSrc();
  if (shown() !== src) {
    userScrolled = false;
    frame.contentWindow.location.replace(new URL(src, location.href));
    paint();
    mark();
    return;
  }
  paint();
}
function follow(inner) {
  const path = inner.location.pathname.slice(1);
  for (const [route, base] of Object.entries(PAGES)) {
    for (const locale of LOCALES) {
      if (path !== localize(base, locale, "", "")) continue;
      state.route = route;
      if (base.startsWith("dashboard/")) {
        state.locale = locale;
        state.palette = "";
        state.look = "";
      }
      return;
    }
    for (const look of LOOKS) {
      if (path !== localize(base, "en-US", "", look)) continue;
      state.route = route;
      state.locale = "en-US";
      state.palette = "";
      state.look = look;
      return;
    }
    for (const palette of PALETTES) {
      if (path !== localize(base, "en-US", palette, "")) continue;
      state.route = route;
      state.locale = "en-US";
      state.palette = palette;
      state.look = "";
      return;
    }
  }
  const look = LOOKS.find((name) => path.startsWith(name + "/components/")) ?? "";
  const rest = look ? path.slice(look.length + 1) : path;
  if (!rest.startsWith("components/")) return;
  state.look = look;
  const component = rest.slice("components/".length).split("/")[0];
  state.route = routeOf(inner.location.hash.slice(1)) || (link(component) ? component : "");
}
function copy(button, clipboard) {
  clipboard?.writeText(location.href).then(() => {
    button.dataset.copied = "";
    setTimeout(() => delete button.dataset.copied, 1500);
  }, () => {});
}
function openInNewTab(inner, target) {
  const url = new URL(location.search + "#/" + target.dataset.route + params(), location.href);
  inner.open(url.href, "_blank", "noopener");
}
function toggleTheme() {
  state.theme = state.theme === "dark" ? "light" : "dark";
  apply();
}
function setDrawer(open) {
  const closing = document.body.dataset.drawer === "open" && !open;
  document.body.dataset.drawer = open ? "open" : "closed";
  menuButton.setAttribute("aria-expanded", String(open));
  if (closing && nav.contains(document.activeElement)) menuButton.focus();
}
function shortcut(event) {
  const target = event.target;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName) || target.isContentEditable) return;
  if (event.key === "/") {
    event.preventDefault();
    setDrawer(true);
    search.focus();
  } else if (event.key === "t") {
    toggleTheme();
  }
}
function mark() {
  const doc = frame.contentDocument;
  if (!doc) return;
  for (const entry of doc.querySelectorAll(".entry[data-current]")) delete entry.dataset.current;
  if (state.route.includes("/")) doc.getElementById(anchorOf(state.route))?.setAttribute("data-current", "");
}
function spy(inner) {
  const root = inner.document.documentElement;
  const atBottom = inner.scrollY + inner.innerHeight >= root.scrollHeight - 2;
  const line = atBottom ? inner.innerHeight - 1 : 80;
  let id = "";
  for (const el of inner.document.querySelectorAll("main > section, .entry")) {
    if (el.getBoundingClientRect().top > line) break;
    id = el.id;
  }
  for (const entry of inner.document.querySelectorAll(".entry[data-current]")) {
    delete entry.dataset.current;
  }
  const route = routeOf(id);
  if (route === state.route) return;
  state.route = route;
  inner.history.replaceState(
    null,
    "",
    route.includes("/") ? "#" + id : inner.location.pathname + inner.location.search,
  );
  paint();
}
function filter() {
  const query = search.value.trim().toLowerCase();
  let any = false;
  for (const item of nav.querySelectorAll("li")) {
    const a = item.querySelector("a");
    item.hidden = query !== "" && !(a.textContent + " " + a.dataset.route).toLowerCase().includes(query);
  }
  for (const details of nav.querySelectorAll("details")) {
    const named = query !== "" && details.dataset.component.includes(query);
    if (named) for (const item of details.querySelectorAll("li")) item.hidden = false;
    const hits = details.querySelectorAll("li:not([hidden])").length;
    details.hidden = query !== "" && hits === 0;
    details.open = query ? hits > 0 : details.dataset.component === openComponent;
  }
  for (const item of nav.querySelectorAll("li:not([hidden])")) {
    if (!item.closest("details[hidden]")) any = true;
  }
  document.getElementById("none").hidden = any;
}
search.addEventListener("input", filter);
search.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    const first = [...nav.querySelectorAll("li:not([hidden]) > a")].find(
      (a) => !a.closest("details[hidden]"),
    );
    first?.click();
  } else if (event.key === "Escape") {
    search.value = "";
    filter();
    search.blur();
  }
});
themeButton.addEventListener("click", toggleTheme);
for (const button of document.querySelectorAll("button[data-width]")) {
  button.addEventListener("click", () => {
    state.width = button.dataset.width;
    apply();
  });
}
localeSelect.addEventListener("change", () => {
  state.locale = localeSelect.value;
  state.palette = "";
  state.look = "";
  apply();
});
paletteSelect.addEventListener("change", () => {
  state.palette = paletteSelect.value;
  state.locale = "en-US";
  state.look = "";
  apply();
});
lookSelect.addEventListener("change", () => {
  state.look = lookSelect.value;
  state.locale = "en-US";
  state.palette = "";
  apply();
});
copyButton.addEventListener("click", () => copy(copyButton, navigator.clipboard));
menuButton.addEventListener("click", () => setDrawer(document.body.dataset.drawer !== "open"));
nav.addEventListener("click", (event) => {
  if (event.target.closest("a")) setDrawer(false);
});
document.addEventListener("keydown", shortcut);
frame.addEventListener("load", () => {
  const inner = frame.contentWindow;
  if (!inner || inner.location.href === "about:blank") return;
  follow(inner);
  paint();
  mark();
  const doc = inner.document;
  doc.addEventListener("keydown", shortcut);
  if (isPage(state.route)) return;
  doc.addEventListener("click", (event) => {
    const target = event.target.closest("a[data-route]");
    if (target) {
      event.preventDefault();
      if (event.metaKey || event.ctrlKey || event.shiftKey) openInNewTab(inner, target);
      else location.hash = "/" + target.dataset.route + params();
      return;
    }
    const button = event.target.closest("button[data-copy]");
    if (!button) return;
    state.route = button.dataset.copy;
    inner.history.replaceState(null, "", "#" + anchorOf(state.route));
    paint();
    mark();
    copy(button, inner.navigator.clipboard);
  });
  doc.addEventListener("auxclick", (event) => {
    const target = event.target.closest("a[data-route]");
    if (!target || event.button !== 1) return;
    event.preventDefault();
    openInNewTab(inner, target);
  });
  for (const type of ["wheel", "touchmove", "keydown", "mousedown"]) {
    doc.addEventListener(type, () => { userScrolled = true; }, { passive: true });
  }
  let pending = false;
  inner.addEventListener("scroll", () => {
    if (!userScrolled || pending) return;
    pending = true;
    inner.requestAnimationFrame(() => {
      pending = false;
      spy(inner);
    });
  });
});
addEventListener("hashchange", () => {
  read();
  setDrawer(false);
  apply();
});
read();
apply();`;

function navigation(groups: Map<string, GalleryEntry[]>, examples: readonly Example[]): string {
  const components = [...groups].map(([component, variants]) => {
    const links = variants.map((entry) => {
      const title = escapeHtml(entry.title);
      const route = `${component}/${entry.variant}`;
      return `<li><a href="#/${route}" data-route="${route}" title="${title}">${title}</a></li>`;
    });
    return `<details data-component="${component}"><summary><a href="#/${component}" data-route="${component}">${component}</a><code>${variants.length}</code></summary><ul>${links.join("")}</ul></details>`;
  });
  const pages = PAGES.map(
    ([id, label]) => `<li><a href="#/${id}" data-route="${id}">${label}</a></li>`,
  );
  const showcase = examplePages(examples).map(
    ([id, label]) => `<li><a href="#/${id}" data-route="${id}">${escapeHtml(label)}</a></li>`,
  );
  const count = [...groups.values()].reduce((sum, variants) => sum + variants.length, 0);
  return `<nav id="nav" aria-label="Preview">
<input id="search" type="search" placeholder="Search ${count} entries" aria-label="Search entries" autocomplete="off" spellcheck="false">
<ul><li><a href="#/" data-route="">All components</a></li></ul>
${groups.size > 0 ? `<h2>Components</h2>\n${components.join("\n")}\n` : ""}<h2>Pages</h2>
<ul>${pages.join("")}</ul>
${showcase.length > 0 ? `<h2>Examples</h2>\n<ul>${showcase.join("")}</ul>\n` : ""}<p id="none" hidden>No matching entries</p>
</nav>`;
}

function shell(input: SiteInput, groups: Map<string, GalleryEntry[]>): string {
  const label = buildLabel(input.build);
  const locales = ["en-US", "de-DE", "ja-JP"].map((locale) => `<option>${locale}</option>`);
  const palettes = PREVIEW_PALETTES.map(
    (p) => `<option value="${p}">${p[0]?.toUpperCase()}${p.slice(1)} palette</option>`,
  );
  const examples = input.examples ?? [];
  const pages = Object.fromEntries(
    [...PAGES, ...examplePages(examples)].map(([id, , path]) => [id, path]),
  );
  const looks = (input.themes ?? []).map((t) => t.name);
  const lookOptions = (input.themes ?? []).map(
    (t) => `<option value="${t.name}">${escapeHtml(t.label)}</option>`,
  );
  const body = `<header>
<button type="button" id="menu" aria-label="Menu" aria-controls="nav" aria-expanded="false">${icon("menu")}</button>
<strong class="brand"><img class="light" src="/_brand/hatchmark-mark-light.svg" alt="Hatchmark" width="16" height="20"><img class="dark" src="/_brand/hatchmark-mark-dark.svg" alt="Hatchmark" width="16" height="20"><span>preview</span></strong>
<code class="info" title="${escapeHtml(input.build.sha ?? "")}">${escapeHtml(label)}</code>
<span class="divider"></span>
<span id="crumb"></span>
<select id="locale" aria-label="Dashboard locale" hidden>${locales.join("")}</select>
<select id="palette" aria-label="Dashboard palette" hidden><option value="">No brand</option>${palettes.join("")}</select>
<select id="look" aria-label="Theme" hidden><option value="">${escapeHtml(DEFAULT_THEME.name)}</option>${lookOptions.join("")}</select>
<button type="button" id="theme" aria-label="Dark theme" aria-pressed="false" title="Dark theme (T)">${icon("sun")}${icon("moon")}</button>
<div role="group" aria-label="Width"><button type="button" data-width="desktop" aria-label="Desktop" aria-pressed="false" title="Desktop">${icon("desktop")}</button><button type="button" data-width="mobile" aria-label="390 px" aria-pressed="false" title="390 px wide">${icon("phone")}</button></div>
<button type="button" id="copy" aria-label="Copy link" title="Copy a link that reopens this view">${icon("link")}<span>Copy link</span></button>
</header>
${navigation(groups, examples)}
<main><iframe id="frame" title="Preview" src="components/"></iframe></main>
<script>
const PAGES = ${JSON.stringify(pages)};
const LOOKS = ${JSON.stringify(looks)};
${SHELL_SCRIPT}
</script>`;
  return htmlDocument(`Hatchmark preview · ${label}`, SHELL_STYLE, body);
}

const GALLERY_STYLE = `main { max-width: 1120px; margin: 0 auto; padding: 24px 16px 48px; }
.examples { list-style: none; margin: 16px 0 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
.examples a { display: flex; flex-direction: column; gap: 4px; height: 100%; padding: 16px; border: 1px solid var(--line); border-radius: 8px; text-decoration: none; }
.examples a:hover { border-color: var(--accent); }
.examples span { font-weight: 500; }
.examples small { color: var(--muted); font-size: 13px; }
h1 { font-size: 20px; font-weight: 600; margin: 0 0 4px; }
h2 { font-size: 16px; font-weight: 600; margin: 0 0 12px; padding-bottom: 6px; border-bottom: 1px solid var(--line); }
p { margin: 0 0 8px; color: var(--muted); }
section { margin-bottom: 40px; }
section, .entry { scroll-margin-top: 16px; }
figure { margin: 0 0 24px; }
figcaption { display: flex; gap: 8px; align-items: baseline; margin-bottom: 8px; }
.entry > figcaption code { margin-right: auto; }
.tile { border: 1px solid var(--line); border-radius: 8px; padding: 16px; overflow-x: auto; }
.entry[data-current] > .tile { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.copy { align-self: center; display: inline-flex; align-items: center; gap: 4px; font: inherit; font-size: 12px; color: var(--muted); background: none; border: 0; border-radius: 6px; padding: 2px 6px; cursor: pointer; opacity: 0; }
.copy .icon { width: 14px; height: 14px; }
.entry:hover .copy, .entry[data-current] .copy, .copy:focus-visible, .copy[data-copied] { opacity: 1; }
.copy:hover { color: var(--fg); background: var(--surface); }
.copy[data-copied]::after { content: "Copied"; }
.index h2 a, .index li a { text-decoration: none; }
.index h2 a:hover, .index li a:hover { text-decoration: underline; }
.index ul { list-style: none; padding: 0; margin: 0 0 32px; columns: 2 320px; column-gap: 32px; }
.index li { break-inside: avoid; padding: 2px 0; }
@media (hover: none) { .copy { opacity: 1; } }
[data-width="mobile"] { scrollbar-width: none; }
[data-width="mobile"]::-webkit-scrollbar { display: none; }
[data-width="mobile"] main { padding-inline: 0; }
[data-width="mobile"] :is(main > :not(section), main > section > :not(figure), .entry > figcaption) { margin-inline: 16px; }
[data-width="mobile"] .tile { border-inline: 0; border-radius: 0; padding-inline: 0; }
footer { color: var(--muted); border-top: 1px solid var(--line); padding-top: 12px; }`;

const GALLERY_SCRIPT = `<script>
{
  const params = new URLSearchParams(location.search);
  const embed = params.has("embed");
  const variant = params.get("embed");
  const pinned = params.get("theme");
  const theme = pinned === "dark" ? "dark" : "light";
  params.delete("embed");
  params.delete("theme");
  const [prefix, inner] = location.pathname.split("/components/");
  const component = inner?.split("/")[0] ?? "";
  const look = prefix?.slice(1) ?? "";
  if (window.top === window.self) {
    const route = location.hash
      ? location.hash.slice(1).replace("--", "/")
      : variant
        ? component + "/" + variant
        : component;
    const search = params.size > 0 ? "?" + params : "";
    const hashParams = new URLSearchParams();
    if (pinned === "dark" || pinned === "light") hashParams.set("theme", pinned);
    if (look) hashParams.set("look", look);
    const query = hashParams.size > 0 ? "?" + hashParams : "";
    location.replace("/" + search + "#/" + route + query);
  } else if (embed) {
    document.documentElement.dataset.theme = theme;
    const style = document.createElement("style");
    style.textContent =
      "section > h2, .copy, footer { display: none; } main { padding: 16px 4px; } .tile { border: 0; padding: 0; } .tile .hm-page { width: auto; max-width: none; }" +
      (variant ? " .entry:not(#" + CSS.escape(component + "--" + variant) + ") { display: none; }" : "");
    document.head.append(style);
  }
}
</script>`;

function galleryDocument(input: SiteInput, title: string, content: string): string {
  const head = `${GALLERY_SCRIPT}${input.head ? `\n${input.head}` : ""}`;
  const label = escapeHtml(buildLabel(input.build));
  const sha = escapeHtml(input.build.sha ?? "local");
  const body = `<main>
${content}
<footer>Build: ${label} (<code>${sha}</code>)</footer>
</main>`;
  return htmlDocument(title, GALLERY_STYLE, body, head);
}

function componentIndex(input: SiteInput, groups: Map<string, GalleryEntry[]>): string {
  if (groups.size === 0) {
    return galleryDocument(
      input,
      "Hatchmark components",
      `<h1>No components yet</h1>
<p>The renderer registers gallery entries in <code>packages/preview/src/entries.ts</code>.</p>`,
    );
  }
  const count = [...groups.values()].reduce((sum, variants) => sum + variants.length, 0);
  const sections = [...groups].map(([component, variants]) => {
    const links = variants.map(
      (entry) =>
        `<li><a href="${component}/#${component}--${entry.variant}" data-route="${component}/${entry.variant}">${escapeHtml(entry.title)}</a></li>`,
    );
    return `<section class="index">
<h2><a href="${component}/" data-route="${component}">${component}</a> <code>${variants.length}</code></h2>
<ul>${links.join("")}</ul>
</section>`;
  });
  return galleryDocument(
    input,
    "Hatchmark components",
    `<h1>Components</h1>
<p>${count} entries in ${groups.size} components.</p>
${sections.join("\n")}`,
  );
}

function componentGallery(input: SiteInput, component: string, variants: GalleryEntry[]): string {
  const figures = variants.map((entry) => {
    const title = escapeHtml(entry.title);
    return `<figure class="entry" id="${component}--${entry.variant}">
<figcaption>${title} <code>${entry.variant}</code><button type="button" class="copy" data-copy="${component}/${entry.variant}" aria-label="Copy link to ${title}" title="Copy link">${icon("link")}</button></figcaption>
<div class="tile">${entry.html}</div>
</figure>`;
  });
  return galleryDocument(
    input,
    `Hatchmark ${component}`,
    `<section id="${component}">
<h2>${component}</h2>
${figures.join("\n")}
</section>`,
  );
}

function exampleIndex(input: SiteInput, examples: readonly Example[]): string {
  const cards = examples.map(
    (example) =>
      `<li><a href="/${example.path}"><b>${escapeHtml(example.company)}</b><span>${escapeHtml(example.title)}</span><small>${escapeHtml(example.description)}</small></a></li>`,
  );
  return galleryDocument(
    input,
    "Hatchmark examples",
    `<h1>Examples</h1>
<p>Complete dashboards built with Hatchmark, one for each kind of business. Each is a project in the repository's <code>examples/</code> folder.</p>
<ul class="examples">${cards.join("")}</ul>`,
  );
}

function notice(title: string, text: string): string {
  return htmlDocument(
    title,
    GALLERY_STYLE,
    `<main>
<h1>${escapeHtml(title)}</h1>
<p>${text}</p>
</main>`,
  );
}

export function renderSite(input: SiteInput): Map<string, string> {
  const examples = input.examples ?? [];
  const groups = groupByComponent(input.entries, examples);
  const site = new Map([
    ["index.html", shell(input, groups)],
    ["components/index.html", componentIndex(input, groups)],
  ]);
  if (examples.length > 0) site.set("examples/index.html", exampleIndex(input, examples));
  for (const [component, variants] of groups) {
    site.set(`components/${component}/index.html`, componentGallery(input, component, variants));
  }
  for (const theme of input.themes ?? []) {
    const themed = { ...input, entries: theme.entries, head: theme.head };
    const themeGroups = groupByComponent(theme.entries);
    site.set(`${theme.name}/components/index.html`, componentIndex(themed, themeGroups));
    for (const [component, variants] of themeGroups) {
      site.set(
        `${theme.name}/components/${component}/index.html`,
        componentGallery(themed, component, variants),
      );
    }
  }
  site.set("404.html", notice("Not found", '<a href="/">Back to the preview</a>'));
  return site;
}
