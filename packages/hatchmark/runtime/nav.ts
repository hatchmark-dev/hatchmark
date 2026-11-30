import { NAV_SIDEBAR_MIN } from "../src/spec/layout.js";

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
    sheet.showModal();
    open.setAttribute("aria-expanded", "true");
    sheet.querySelector<HTMLElement>("a[aria-current=page]")?.focus();
  });
  sheet.addEventListener("close", () => {
    open.setAttribute("aria-expanded", "false");
    open.focus();
  });
  sheet.querySelector("[data-hm-sheet-close]")?.addEventListener("click", () => sheet.close());
  const view = doc.defaultView;
  view?.matchMedia(`(min-width:${NAV_SIDEBAR_MIN}px)`).addEventListener("change", (event) => {
    if (event.matches) sheet.close();
  });
  view?.addEventListener("beforeprint", () => sheet.close());
  sheet.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const stops = [...sheet.querySelectorAll<HTMLElement>("a[href],button")];
    const edge = event.shiftKey ? stops[0] : stops.at(-1);
    if (doc.activeElement !== edge) return;
    event.preventDefault();
    (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
  });
  sheet.addEventListener("click", (event) => {
    if (event.target !== sheet) return;
    const box = sheet.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) sheet.close();
  });
}
