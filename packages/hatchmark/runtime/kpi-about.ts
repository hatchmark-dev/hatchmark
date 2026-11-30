const OPEN = "hm-about-open";

const kpiOf = (node: EventTarget | null): HTMLElement | null =>
  node instanceof Element ? node.closest<HTMLElement>(".hm-kpi") : null;

const aboutOf = (node: EventTarget | null): HTMLButtonElement | null =>
  node instanceof Element ? node.closest<HTMLButtonElement>(".hm-kpi-about") : null;

const descOf = (kpi: HTMLElement) => kpi.querySelector<HTMLElement>(":scope > .hm-kpi-desc");

const floating = (desc: HTMLElement) => getComputedStyle(desc).position === "fixed";

function place(kpi: HTMLElement, desc: HTMLElement): void {
  const label = kpi.querySelector(".hm-kpi-label")?.getBoundingClientRect();
  if (!label) return;
  desc.style.maxWidth = `${Math.max(120, Math.min(260, window.innerWidth - 8))}px`;
  desc.style.left = desc.style.top = "0";
  const origin = desc.getBoundingClientRect();
  const left = Math.min(Math.max(4, label.left - 8), window.innerWidth - origin.width - 4);
  const lines = [...kpi.querySelectorAll(":scope > :is(.hm-kpi-note, .hm-kt)")];
  const below = Math.max(label.bottom, ...lines.map((line) => line.getBoundingClientRect().bottom));
  const above = label.top - 6 - origin.height;
  const top = above >= 4 ? above : below + 6;
  desc.style.left = `${left - origin.left}px`;
  desc.style.top = `${top - origin.top}px`;
  const trigger = kpi.querySelector(".hm-kpi-about")?.getBoundingClientRect() ?? label;
  const from = Math.min(left, trigger.left);
  const bridge =
    above >= 4
      ? [origin.height, label.top - above - origin.height]
      : [label.bottom - top, top - label.bottom];
  desc.style.setProperty("--hm-bridge-x", `${from - left - 1}px`);
  desc.style.setProperty(
    "--hm-bridge-w",
    `${Math.max(left + origin.width, trigger.right) - from}px`,
  );
  desc.style.setProperty("--hm-bridge-y", `${(bridge[0] ?? 0) - 1}px`);
  desc.style.setProperty("--hm-bridge-h", `${bridge[1] ?? 0}px`);
}

function open(kpi: HTMLElement): void {
  const desc = descOf(kpi);
  if (!desc) return;
  for (const other of document.querySelectorAll<HTMLElement>(`.hm-kpi.${OPEN}`))
    if (other !== kpi) close(other);
  kpi.classList.add(OPEN);
  kpi.querySelector(".hm-kpi-about")?.setAttribute("aria-expanded", "true");
  if (floating(desc)) place(kpi, desc);
}

function close(kpi: HTMLElement): void {
  kpi.classList.remove(OPEN);
  kpi.querySelector(".hm-kpi-about")?.setAttribute("aria-expanded", "false");
}

function closeAll(only?: (desc: HTMLElement) => boolean): void {
  for (const kpi of document.querySelectorAll<HTMLElement>(`.hm-kpi.${OPEN}`)) {
    const desc = descOf(kpi);
    if (!only || (desc && only(desc))) close(kpi);
  }
}

/**
 * Wires every KPI label that carries a description, present and future, through listeners on the
 * document, so remounting part of the page never adds a second listener to a label.
 */
export function wireKpiAbout(): void {
  document.addEventListener("click", (event) => {
    const about = aboutOf(event.target);
    const kpi = kpiOf(about);
    if (about && kpi) {
      if (kpi.classList.contains(OPEN)) close(kpi);
      else open(kpi);
      return;
    }
    if (event.target instanceof Element && event.target.closest(".hm-kpi-desc")) return;
    closeAll();
  });
  document.addEventListener("mouseover", (event) => {
    const kpi = kpiOf(aboutOf(event.target));
    const desc = kpi && descOf(kpi);
    if (kpi && desc && floating(desc)) open(kpi);
  });
  document.addEventListener("mouseout", (event) => {
    const hovered = (node: EventTarget | null) =>
      node instanceof Element ? node.closest(".hm-kpi-about, .hm-kpi-desc") : null;
    const from = hovered(event.target);
    const kpi = kpiOf(from);
    const desc = kpi && descOf(kpi);
    if (!from || !kpi || !desc || !floating(desc)) return;
    const to = hovered(event.relatedTarget);
    if (to && kpiOf(to) === kpi) return;
    if (!kpi.querySelector(".hm-kpi-about")?.matches(":focus-visible")) close(kpi);
  });
  document.addEventListener("focusin", (event) => {
    const about = aboutOf(event.target);
    const kpi = kpiOf(about);
    if (about && kpi && about.matches(":focus-visible")) open(kpi);
  });
  document.addEventListener("focusout", (event) => {
    const kpi = kpiOf(aboutOf(event.target));
    const desc = kpi && descOf(kpi);
    if (kpi && desc && floating(desc)) close(kpi);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeAll();
  });
  window.addEventListener("scroll", () => closeAll(floating), { capture: true, passive: true });
  window.addEventListener("resize", () => closeAll(floating));
}
