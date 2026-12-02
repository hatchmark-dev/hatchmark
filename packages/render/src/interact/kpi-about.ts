const OPEN = "hm-about-open";
const pinned = new WeakSet<HTMLElement>();
const wirings = new WeakMap<
  Document | ShadowRoot,
  { root: AbortController; users: Set<AbortSignal> }
>();

const owners = new WeakMap<HTMLElement, AbortSignal>();

const kpiOf = (node: EventTarget | null): HTMLElement | null => {
  const kpi = node instanceof Element ? node.closest<HTMLElement>(".hm-kpi") : null;
  return kpi && owners.get(kpi)?.aborted === false ? kpi : null;
};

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
  const lines = [...kpi.querySelectorAll(":scope > :is(.hm-kpi-note, .hm-kt, .hm-spark)")];
  const below = Math.max(label.bottom, ...lines.map((line) => line.getBoundingClientRect().bottom));
  const above = label.top - 6 - origin.height;
  desc.style.left = `${left - origin.left}px`;
  desc.style.top = `${(above >= 4 ? above : below + 6) - origin.top}px`;
}

function open(kpi: HTMLElement): void {
  const desc = descOf(kpi);
  if (!desc) return;
  for (const other of (kpi.getRootNode() as ParentNode).querySelectorAll<HTMLElement>(
    `.hm-kpi.${OPEN}`,
  ))
    if (other !== kpi) close(other);
  kpi.classList.add(OPEN);
  kpi.querySelector(".hm-kpi-about")?.setAttribute("aria-expanded", "true");
  if (floating(desc)) place(kpi, desc);
}

function close(kpi: HTMLElement): void {
  pinned.delete(kpi);
  kpi.classList.remove(OPEN);
  kpi.querySelector(".hm-kpi-about")?.setAttribute("aria-expanded", "false");
}

function closeAll(root: ParentNode, only?: (desc: HTMLElement) => boolean): void {
  for (const kpi of root.querySelectorAll<HTMLElement>(`.hm-kpi.${OPEN}`)) {
    const desc = descOf(kpi);
    if (!only || (desc && only(desc))) close(kpi);
  }
}

/** Lets the KPI's description open until signal aborts, and closes it then. */
export function ownKpi(kpi: HTMLElement, signal: AbortSignal): void {
  owners.set(kpi, signal);
  signal.addEventListener("abort", () => close(kpi), { once: true });
}

/**
 * Wires every KPI label that carries a description, present and future, through listeners on the
 * document or shadow root while any signal it was wired with stays live and the root is connected.
 */
export function wireKpiAbout(root: Document | ShadowRoot, signal: AbortSignal): void {
  if (signal.aborted) return;
  let wiring = wirings.get(root);
  if (wiring === undefined || wiring.root.signal.aborted) {
    wiring = { root: new AbortController(), users: new Set() };
    wirings.set(root, wiring);
    listen(root, wiring.root);
  }
  const { users } = wiring;
  const shared = wiring.root;
  users.add(signal);
  signal.addEventListener(
    "abort",
    () => {
      users.delete(signal);
      if (users.size === 0) shared.abort();
    },
    { once: true, signal: shared.signal },
  );
}

function listen(root: Document | ShadowRoot, controller: AbortController): void {
  const { signal } = controller;
  const connected = () => {
    if (!root.isConnected) controller.abort();
    return root.isConnected;
  };
  root.addEventListener(
    "click",
    (event) => {
      const about = aboutOf(event.target);
      const kpi = kpiOf(about);
      if (about && !kpi) return;
      if (about && kpi) {
        const hovered = kpi.classList.contains(OPEN) && !pinned.has(kpi) && about.matches(":hover");
        if (hovered) pinned.add(kpi);
        else if (kpi.classList.contains(OPEN)) close(kpi);
        else {
          open(kpi);
          pinned.add(kpi);
        }
        return;
      }
      if (event.target instanceof Element && event.target.closest(".hm-kpi-desc")) return;
      closeAll(root);
    },
    { signal },
  );
  root.addEventListener(
    "pointerover",
    (event) => {
      if ((event as PointerEvent).pointerType !== "mouse") return;
      const kpi = kpiOf(aboutOf(event.target));
      const desc = kpi && descOf(kpi);
      if (kpi && desc && floating(desc) && !kpi.classList.contains(OPEN)) open(kpi);
    },
    { signal },
  );
  root.addEventListener(
    "pointerout",
    (event) => {
      if ((event as PointerEvent).pointerType !== "mouse") return;
      const kpi = kpiOf(event.target);
      const desc = kpi && descOf(kpi);
      if (!kpi || !desc || !floating(desc) || !kpi.classList.contains(OPEN)) return;
      if (kpiOf((event as PointerEvent).relatedTarget) === kpi || pinned.has(kpi)) return;
      if (!kpi.querySelector(".hm-kpi-about")?.matches(":focus-visible")) close(kpi);
    },
    { signal },
  );
  root.addEventListener(
    "focusin",
    (event) => {
      const about = aboutOf(event.target);
      const kpi = kpiOf(about);
      if (about && kpi && about.matches(":focus-visible")) open(kpi);
    },
    { signal },
  );
  root.addEventListener(
    "focusout",
    (event) => {
      const kpi = kpiOf(aboutOf(event.target));
      const desc = kpi && descOf(kpi);
      if (kpi && desc && floating(desc)) close(kpi);
    },
    { signal },
  );
  root.addEventListener(
    "keydown",
    (event) => {
      if ((event as KeyboardEvent).key === "Escape") closeAll(root);
    },
    { signal },
  );
  window.addEventListener("scroll", () => connected() && closeAll(root, floating), {
    signal,
    capture: true,
    passive: true,
  });
  window.addEventListener("resize", () => connected() && closeAll(root, floating), { signal });
}
