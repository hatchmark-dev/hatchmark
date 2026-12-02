/// <reference types="vite/client" />

interface CardUpdate {
  section?: number;
  index: number;
  kpi?: number;
  html: string;
}

const state = JSON.parse(document.getElementById("hm-dev")?.textContent ?? "{}") as {
  dashboard?: string;
  version?: number;
};

const fragment = (html: string): Element | null => {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content.firstElementChild;
};

const checked = (group: Element | null | undefined): string | undefined =>
  group?.querySelector<HTMLElement>("button[aria-checked=true]")?.dataset.hmGrain;

const keepGrains = (before: Element, after: Element) => {
  const old = [...before.querySelectorAll(".hm-seg")];
  const page = checked(document.querySelector("[data-hm-grain-filter]"));
  after.querySelectorAll(".hm-seg").forEach((group, i) => {
    for (const key of [checked(old[i]), page]) {
      const button = [...group.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.dataset.hmGrain === key,
      );
      if (key === undefined || !button) continue;
      if (button.getAttribute("aria-checked") !== "true") button.click();
      return;
    }
  });
};

const hot = import.meta.hot;
if (hot) {
  hot.on(
    "hatchmark:update",
    (event: { dashboard: string; cards: CardUpdate[]; periods?: string; segments?: string }) => {
      if (event.dashboard !== state.dashboard) return;
      const periods = document.querySelector("script[data-hm-periods]");
      if (event.periods !== undefined && periods) periods.textContent = event.periods;
      const segments = document.querySelector("script[data-hm-segments]");
      if (event.segments !== undefined && segments) segments.textContent = event.segments;
      const main = document.querySelector("main");
      for (const update of event.cards) {
        const grid = update.section === undefined ? main : main?.children[update.section];
        const item = grid?.children[update.index];
        const target =
          update.kpi === undefined ? item : item?.querySelectorAll(":scope > .hm-kpi")[update.kpi];
        const next = fragment(update.html);
        if (!target || !next) {
          location.reload();
          return;
        }
        window.hatchmark?.release(target);
        target.replaceWith(next);
        window.hatchmark?.mount(next);
        keepGrains(target, next);
      }
      if (event.periods !== undefined || event.segments !== undefined) window.hatchmark?.refresh();
    },
  );
  hot.on("hatchmark:reload", (event: { dashboard?: string }) => {
    if (event.dashboard === undefined || event.dashboard === state.dashboard) location.reload();
  });
  hot.on("hatchmark:error", (event: { overlay: string }) => {
    document.getElementById("hm-dev-overlay")?.remove();
    const overlay = fragment(event.overlay);
    if (overlay) document.body.append(overlay);
  });
  hot.on("hatchmark:ok", () => {
    document.getElementById("hm-dev-overlay")?.remove();
  });
  hot.on("hatchmark:live", () => {
    console.debug("[hatchmark] connected.");
  });
  hot.send("hatchmark:ready", { version: state.version });
}
