const THEMES = ["light", "dark"];

interface Site {
  root: URL;
  keep: Map<string, string[]>;
}

function readSite(): Site | undefined {
  const script = document.querySelector<HTMLScriptElement>("script[data-hm-pages]");
  if (!script?.textContent) return undefined;
  return {
    root: new URL(script.dataset.hmBase ?? "./", location.href),
    keep: new Map(Object.entries(JSON.parse(script.textContent) as Record<string, string[]>)),
  };
}

function shared(url: URL, site: Site): string[] | undefined {
  const { root, keep } = site;
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return undefined;
  const bare = (pathname: string) => pathname.replace(/index\.html$/, "");
  if (bare(url.pathname) === bare(location.pathname)) return undefined;
  const rest = url.pathname.slice(root.pathname.length);
  if (rest === "" || rest === "index.html") return [];
  const page = /^((?:[^/]+\/)*[^/]+)\/(?:index\.html)?$/.exec(rest)?.[1];
  if (page === undefined) return undefined;
  try {
    return keep.get(decodeURIComponent(page));
  } catch {
    return undefined;
  }
}

function release(link: HTMLAnchorElement): void {
  if (link.dataset.hmPage === undefined) return;
  const authored = link.dataset.hmHref;
  if (authored !== undefined && link.getAttribute("href") === link.dataset.hmSet) {
    link.setAttribute("href", authored);
  }
  delete link.dataset.hmPage;
  delete link.dataset.hmHref;
  delete link.dataset.hmSet;
}

function carry(link: HTMLAnchorElement, site: Site, params: URLSearchParams, theme?: string): void {
  const live = link.getAttribute("href");
  const authored = live !== null && live === link.dataset.hmSet ? link.dataset.hmHref : live;
  let url: URL | undefined;
  try {
    url = authored == null ? undefined : new URL(authored, location.href);
  } catch {
    url = undefined;
  }
  const ids = url === undefined || link.hasAttribute("download") ? undefined : shared(url, site);
  if (url === undefined || authored == null || ids === undefined) {
    release(link);
    return;
  }
  const query = new URLSearchParams(url.search);
  for (const id of ids) {
    if (query.has(id)) continue;
    for (const value of params.getAll(id)) query.append(id, value);
  }
  if (theme !== undefined && !query.has("theme")) query.set("theme", theme);
  const search = query.toString();
  const path = authored.split(/[?#]/)[0] ?? "";
  const next = `${path}${search === "" ? "" : `?${search}`}${url.hash}`;
  link.dataset.hmHref = authored;
  link.dataset.hmSet = next;
  link.dataset.hmPage = "";
  if (live !== next) link.setAttribute("href", next);
}

export function linkPages(): void {
  const site = readSite();
  if (site === undefined) return;
  const sync = () => {
    const params = new URLSearchParams(location.search);
    const theme = document.documentElement.dataset.theme;
    const kept = theme !== undefined && THEMES.includes(theme) ? theme : undefined;
    for (const link of document.querySelectorAll<HTMLAnchorElement>("a")) {
      carry(link, site, params, kept);
    }
  };
  const ruled =
    typeof HTMLScriptElement.supports === "function" &&
    HTMLScriptElement.supports("speculationrules");
  let hint: HTMLLinkElement | undefined;
  const intent = (event: Event) => {
    sync();
    if (ruled) return;
    const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>("a[data-hm-page]");
    if (!link || hint?.href === link.href) return;
    hint?.remove();
    hint = document.createElement("link");
    hint.rel = "prefetch";
    hint.href = link.href;
    document.head.append(hint);
  };
  for (const type of ["pointerover", "focusin", "touchstart"]) {
    document.addEventListener(type, intent, { passive: true });
  }
  for (const type of ["click", "keyup", "change", "contextmenu"]) {
    document.addEventListener(type, sync);
  }
  new MutationObserver(sync).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["href", "download"],
  });
  sync();
  if (ruled && document.querySelector(PAGE_RULES)) warmNav();
}

const WARM_LIMIT = 10;
const PAGE_RULES = 'script[type="speculationrules"]:not([data-hm-warm])';

function warmNav(): void {
  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }
  ).connection;
  if (connection?.saveData || /2g$/.test(connection?.effectiveType ?? "")) return;
  if (typeof requestIdleCallback !== "function") return;
  const warmed = new Set<string>();
  const warm = (urls: string[]) => {
    const batch = [...new Set(urls)]
      .filter((url) => !warmed.has(url))
      .slice(0, WARM_LIMIT - warmed.size);
    if (batch.length === 0 || !document.querySelector(PAGE_RULES)) return;
    for (const url of batch) warmed.add(url);
    const rules = document.createElement("script");
    rules.type = "speculationrules";
    rules.dataset.hmWarm = "";
    rules.textContent = JSON.stringify({ prefetch: [{ urls: batch, eagerness: "immediate" }] });
    document.head.append(rules);
  };
  const seen = new IntersectionObserver((entries) => {
    const links = entries
      .filter((entry) => entry.isIntersecting)
      .map((entry) => entry.target as HTMLAnchorElement)
      .filter((link) => link.dataset.hmPage !== undefined);
    for (const link of links) seen.unobserve(link);
    if (links.length > 0) requestIdleCallback(() => warm(links.map((link) => link.href)));
  });
  const observe = () => {
    for (const link of document.querySelectorAll(".hm-nav-list a, .hm-sheet a")) seen.observe(link);
  };
  const begin = () =>
    document.readyState === "complete"
      ? requestIdleCallback(observe)
      : addEventListener("load", () => requestIdleCallback(observe), { once: true });
  if ((document as Document & { prerendering?: boolean }).prerendering)
    document.addEventListener("prerenderingchange", begin, { once: true });
  else begin();
}
