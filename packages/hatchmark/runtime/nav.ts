import { NAV_SIDEBAR_MIN } from "@hatchmark/render/spec/layout.js";

export function mountNav(doc: Document): void {
  if (doc.location.protocol === "file:") {
    for (const link of doc.querySelectorAll<HTMLAnchorElement>(".hm-nav a, .hm-sheet a")) {
      const href = link.getAttribute("href") ?? "";
      if (/^\.\.\/[^/]+\/$/.test(href)) link.setAttribute("href", `${href}index.html`);
    }
  }
  const sidebar = doc.querySelector<HTMLElement>("nav.hm-nav");
  const current = sidebar?.querySelector<HTMLElement>("a[aria-current=page]");
  if (sidebar && current && sidebar.scrollHeight > sidebar.clientHeight) {
    const top = current.offsetTop - sidebar.offsetTop;
    if (top + current.offsetHeight > sidebar.clientHeight) {
      sidebar.scrollTop = top - sidebar.clientHeight / 2;
    }
  }
  const sheet = doc.querySelector<HTMLDialogElement>("dialog.hm-sheet");
  const open = doc.querySelector<HTMLButtonElement>("[data-hm-sheet-open]");
  if (!sheet || !open) return;
  open.addEventListener("click", () => {
    const root = doc.documentElement;
    root.toggleAttribute("data-hm-gutter", (doc.defaultView?.innerWidth ?? 0) > root.clientWidth);
    sheet.style.setProperty("--hm-sheet-w", `${root.clientWidth}px`);
    open.removeAttribute("data-hm-closed");
    sheet.removeAttribute("data-hm-instant");
    sheet.showModal();
    open.setAttribute("aria-expanded", "true");
    sheet.querySelector<HTMLElement>("a[aria-current=page]")?.focus();
  });
  sheet.addEventListener("close", () => {
    open.setAttribute("aria-expanded", "false");
    open.setAttribute("data-hm-closed", "");
    const now = doc.activeElement;
    if (now === null || now === doc.body || sheet.contains(now)) open.focus();
  });
  sheet.querySelector("[data-hm-sheet-close]")?.addEventListener("click", () => sheet.close());
  sheet.querySelector(".hm-sheet-list")?.addEventListener("click", (event) => {
    if ((event.target as Element).closest("a")) sheet.close();
  });
  const view = doc.defaultView;
  view?.matchMedia(`(min-width:${NAV_SIDEBAR_MIN}px)`).addEventListener("change", (event) => {
    if (event.matches) sheet.close();
  });
  view?.addEventListener("beforeprint", () => sheet.close());
  view?.addEventListener("pageshow", (event) => {
    if (event.persisted) sheet.close();
  });
  sheet.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const stops = [...sheet.querySelectorAll<HTMLElement>("a[href],button")];
    const edge = event.shiftKey ? stops[0] : stops.at(-1);
    if (doc.activeElement !== edge) return;
    event.preventDefault();
    (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
  });
  sheet.addEventListener("click", (event) => {
    if (event.target === sheet) sheet.close();
  });
  const heading = doc.querySelector(".hm-page h1");
  if (!sidebar || !heading || typeof IntersectionObserver !== "function") return;
  new IntersectionObserver(
    ([entry]) => {
      if (!entry) return;
      const under =
        !entry.isIntersecting && entry.boundingClientRect.bottom <= (entry.rootBounds?.top ?? 56);
      if (under === sidebar.hasAttribute("data-hm-scrolled")) return;
      sidebar.setAttribute("data-hm-swapped", "");
      for (const bar of [sidebar, sheet]) bar.toggleAttribute("data-hm-scrolled", under);
    },
    { rootMargin: "-56px 0px 0px 0px" },
  ).observe(heading);
}
