import { ANNOTATIONS, FIRST_WEEK, LAST_WEEK, PLANS, WEEKLY } from "./data.ts";

const WEEK = 7 * 86400000;
const start = Date.parse(`${FIRST_WEEK}T00:00:00Z`);

const weekDate = (week: number) => new Date(start + week * WEEK);
const date = (d: Date, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options }).format(d);
const usd = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
const total = (week: number) => WEEKLY.reduce((sum, plan) => sum + (plan[week] ?? 0), 0);
const TIP_WIDTH = 208;
const TIP_STYLE =
  "position:absolute;display:none;flex-direction:column;gap:6px;width:208px;padding:8px 10px;background:var(--color-card);border:1px solid var(--color-border-strong);border-radius:var(--radius-tooltip);box-shadow:#00000014 0px 4px 12px;pointer-events:none;z-index:1";
const ROW_STYLE = "display:flex;align-items:center;justify-content:space-between;gap:16px";
const LABEL_STYLE = "color:var(--color-text-muted);font:13px/18px var(--font-sans)";
const VALUE_STYLE =
  "color:var(--color-text);font:500 13px/18px var(--font-num);font-feature-settings:'tnum';white-space:pre";
const NOTE_STYLE =
  "display:none;padding-top:6px;border-top:1px solid var(--color-border);color:var(--color-text-muted);font:12px/16px var(--font-sans);white-space:normal";

function tipLeft(container: HTMLElement, left: number) {
  let right = window.innerWidth;
  for (let e = container.parentElement; e; e = e.parentElement) {
    if (getComputedStyle(e).overflowX !== "visible")
      right = Math.min(right, e.getBoundingClientRect().right);
  }
  const box = container.getBoundingClientRect();
  const scale = box.width / container.offsetWidth;
  return Math.max(0, Math.min(left, (right - box.left) / scale - TIP_WIDTH - 8));
}

function element(tag: string, style: string, text = ""): HTMLElement {
  const el = document.createElement(tag);
  el.setAttribute("style", style);
  el.textContent = text;
  return el;
}

function svgElement(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function interactive(
  container: HTMLElement,
  label: string,
  weeks: () => number,
  show: (index: number | undefined) => string,
  x: (index: number) => number,
  live: HTMLElement,
) {
  let index: number | undefined;
  container.tabIndex = 0;
  container.setAttribute("role", "group");
  container.setAttribute(
    "aria-label",
    `${label}. Use the left and right arrow keys to read each week.`,
  );
  container.style.touchAction = "pan-y";
  container.style.cursor = "crosshair";
  const at = (clientX: number) => {
    const box = container.getBoundingClientRect();
    const local = ((clientX - box.left) / box.width) * container.offsetWidth;
    let best = 0;
    for (let i = 1; i < weeks(); i++)
      if (Math.abs(x(i) - local) < Math.abs(x(best) - local)) best = i;
    return best;
  };
  container.addEventListener("pointermove", (e) => {
    index = at(e.clientX);
    show(index);
  });
  container.addEventListener("pointerdown", (e) => {
    index = at(e.clientX);
    show(index);
  });
  container.addEventListener("pointerleave", (e) => {
    if (e.pointerType !== "mouse") return;
    index = undefined;
    show(undefined);
  });
  container.addEventListener("blur", () => {
    index = undefined;
    show(undefined);
  });
  container.addEventListener("keydown", (e) => {
    const last = weeks() - 1;
    const keys: Record<string, number> = {
      ArrowLeft: Math.max(0, (index ?? last + 1) - 1),
      ArrowRight: Math.min(last, (index ?? -1) + 1),
      Home: 0,
      End: last,
    };
    if (e.key === "Escape") {
      index = undefined;
      show(undefined);
      return;
    }
    const next = keys[e.key];
    if (next === undefined) return;
    e.preventDefault();
    index = next;
    live.textContent = show(index);
  });
}

function eightWeeks(container: HTMLElement, live: HTMLElement) {
  const svg = container.querySelector("svg") as SVGSVGElement;
  const x0 = 42.6;
  const xn = svg.viewBox.baseVal.width - 4;
  const x = (i: number) => x0 + (i * (xn - x0)) / 7;
  const y = (v: number) => 128 - ((v - 1.1e6) / 0.4e6) * 120;
  const c = LAST_WEEK - 7;
  const p = LAST_WEEK - 15;

  const cross = svgElement("g", { style: "display:none" });
  const rule = svgElement("line", { y1: "8", y2: "128", stroke: "var(--color-border-strong)" });
  const dotCur = svgElement("circle", {
    r: "3.5",
    fill: "var(--color-c1)",
    stroke: "var(--color-card)",
    "stroke-width": "2",
  });
  const dotPrev = svgElement("circle", {
    r: "3.5",
    fill: "var(--color-card)",
    stroke: "var(--color-c1)",
    "stroke-width": "1.5",
  });
  cross.append(rule, dotPrev, dotCur);
  svg.append(cross);
  const tip = element("div", TIP_STYLE);
  const title = element(
    "div",
    "color:var(--color-text);font:500 12px/16px var(--font-sans);white-space:pre",
  );
  const rows = ["This period", "Previous", "Change"].map((name) => {
    const row = element("div", ROW_STYLE);
    const value = element("div", VALUE_STYLE);
    row.append(element("div", LABEL_STYLE, name), value);
    tip.append(row);
    return value;
  });
  tip.prepend(title);
  container.append(tip);

  const show = (i: number | undefined) => {
    if (i === undefined) {
      cross.style.display = "none";
      tip.style.display = "none";
      return "";
    }
    const a = total(c + i);
    const b = total(p + i);
    const cx = String(x(i));
    rule.setAttribute("x1", cx);
    rule.setAttribute("x2", cx);
    dotCur.setAttribute("cx", cx);
    dotCur.setAttribute("cy", String(y(a)));
    dotPrev.setAttribute("cx", cx);
    dotPrev.setAttribute("cy", String(y(b)));
    cross.style.display = "";
    const change = (a / b - 1) * 100;
    title.textContent = `Week of ${date(weekDate(c + i), { month: "short", day: "numeric", year: "numeric" })}`;
    rows[0].textContent = usd(a);
    rows[1].textContent = usd(b);
    rows[2].textContent = `${change >= 0 ? "▲ +" : "▼ −"}${Math.abs(change).toFixed(1)}%`;
    rows[2].style.color = change >= 0 ? "var(--color-good)" : "var(--color-bad)";
    tip.style.display = "flex";
    const width = container.offsetWidth;
    const left = x(i) + 14 + TIP_WIDTH > width ? x(i) - 14 - TIP_WIDTH : x(i) + 14;
    tip.style.left = `${tipLeft(container, left)}px`;
    tip.style.top = "0px";
    return `${title.textContent}: ${rows[0].textContent}, previous ${rows[1].textContent}, ${rows[2].textContent}`;
  };
  interactive(
    container,
    "Weekly revenue, last 8 weeks against the 8 before",
    () => 8,
    show,
    x,
    live,
  );
}

function yearChart(container: HTMLElement, live: HTMLElement) {
  const lines = [...container.querySelectorAll<SVGLineElement>("[data-a]")];
  const notes = [...container.querySelectorAll<HTMLElement>("[data-al]")];
  const cross = container.querySelector("[data-cross]") as SVGGElement;
  const rule = cross.querySelector("line") as SVGLineElement;
  const dots = [...cross.querySelectorAll("circle")];
  const tip = container.querySelector("[data-tip]") as HTMLElement;
  const title = tip.querySelector("[data-tt]") as HTMLElement;
  const values = [...tip.querySelectorAll<HTMLElement>("[data-tv]")];
  const note = element("div", NOTE_STYLE);
  tip.append(note);
  tip.style.pointerEvents = "none";
  const x = (i: number) => 44.4 + i * 14.2;
  const y = (v: number) => 256 - (v * 212) / 800000;
  const PIN = 44;
  const first = LAST_WEEK - 51;

  const mark = (active: number) => {
    ANNOTATIONS.forEach((a, k) => {
      const on = k === active;
      lines[k]?.setAttribute("stroke", on ? "var(--color-text-muted)" : "var(--color-text-subtle)");
      lines[k]?.setAttribute("stroke-dasharray", on ? "none" : "2 3");
      if (notes[k]) {
        notes[k].style.color = on ? "var(--color-text)" : "var(--color-text-muted)";
        notes[k].style.fontWeight = on ? "500" : "400";
      }
      if (on) note.textContent = a.note;
    });
    note.style.display = active >= 0 ? "block" : "none";
  };

  const show = (i: number | undefined) => {
    const week = i === undefined ? PIN : first + i;
    const index = week - first;
    const cx = String(x(index));
    rule.setAttribute("x1", cx);
    rule.setAttribute("x2", cx);
    dots.forEach((dot, s) => {
      dot.setAttribute("cx", cx);
      dot.setAttribute("cy", String(y(WEEKLY[s]?.[week] ?? 0)));
    });
    title.textContent = `Week of ${date(weekDate(week), { month: "short", day: "numeric", year: "numeric" })}`;
    values.forEach((el, s) => {
      el.textContent = usd(s < 3 ? (WEEKLY[s]?.[week] ?? 0) : total(week));
    });
    const left = x(index) - 14 - TIP_WIDTH < 44 ? x(index) + 14 : x(index) - 14 - TIP_WIDTH;
    tip.style.left = `${tipLeft(container, left)}px`;
    mark(i === undefined ? -1 : ANNOTATIONS.findIndex((a) => Math.abs(a.week - week) <= 1));
    return `${title.textContent}: ${PLANS.map((p, s) => `${p.name} ${values[s]?.textContent}`).join(", ")}, total ${values[3]?.textContent}${note.style.display === "block" ? `. ${note.textContent}` : ""}`;
  };
  interactive(
    container,
    "Weekly revenue by plan, last 52 weeks, with annotations",
    () => 52,
    show,
    x,
    live,
  );
  for (const [k, label] of notes.entries()) {
    label.style.pointerEvents = "auto";
    label.addEventListener("pointerenter", () => show((ANNOTATIONS[k]?.week ?? 0) - first));
  }
}

function setup(root: HTMLElement) {
  const live = element(
    "div",
    "position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap",
  );
  live.setAttribute("aria-live", "polite");
  root.append(live);
  const frame = root.firstElementChild;
  const scroll = (top: number) =>
    frame?.scrollTo({
      top,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  const reveal = (chart: Element | null | undefined) => {
    if (!frame || !chart) return;
    const hidden = chart.getBoundingClientRect().bottom + 16 - frame.getBoundingClientRect().bottom;
    if (hidden > 0) scroll(frame.scrollTop + hidden);
  };
  root.addEventListener("focusin", (e) => {
    reveal((e.target as Element).closest("[data-chart]"));
  });
  root.addEventListener("pointerover", (e) => {
    if (e.pointerType === "mouse") reveal((e.target as Element).closest("[data-chart]"));
  });
  root.addEventListener("pointerleave", () => {
    if (!root.contains(document.activeElement)) scroll(0);
  });
  root.addEventListener("focusout", (e) => {
    if (!root.contains(e.relatedTarget as Node | null)) scroll(0);
  });
  const w8 = root.querySelector<HTMLElement>('[data-chart="w8"]');
  if (w8) eightWeeks(w8, live);
  const y52 = root.querySelector<HTMLElement>('[data-chart="y52"]');
  if (y52) yearChart(y52, live);
}

for (const root of document.querySelectorAll<HTMLElement>("[data-hero]")) setup(root);
